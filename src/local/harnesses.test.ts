import { historicalKilo, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import { cp, mkdtemp, readFile, readdir, rm, writeFile, mkdir, chmod, stat, symlink, truncate, utimes } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { PiTurnOptions, PiTurnResult } from 'veritaserum/pi';
import { bundledRegistry } from '../registry.js';
import { PI_COMPACTION_MODEL_OVERRIDE, PI_DEFAULT_RETRY_SETTINGS, PI_MAX_OUTPUT_TOKENS, PI_MIN_WORKING_CONTEXT_TOKENS, PI_MODEL_COMPAT, PI_SESSION_EXTENSION_FILE, PI_SESSION_EXTENSION_MAX_BYTES, PI_WORKING_CONTEXT_TOKENS, configurePi, getPiSessionExtensionSource, migrateManagedPiWorkingContext, piProfilePath } from './pi-setup.js';
import { admitListed } from './fixtures/admitted-models.js';
import { createLocalApp } from './api.js';
import { HARNESSES, claudeProfilePath, configureClaude, configureCodex, configureOpenCode, connectHarness, configuredHarnesses, detectHarnesses, launchCodex, launchLines, onPath, opencodeProfilePath, runHarness, writeConfig } from './harnesses.js';
import { bundlePiModule, PI_BUNDLES, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE, PI_GRAMMAR_SPECS, stampPiModuleReferences } from './pi-bundles.js';
const PI_AUDIT_MODULE_FILE = PI_BUNDLES.audit.file;
const PI_CONTEXT_MODULE_FILE = PI_BUNDLES.context.file;
const PI_RECEIPTS_MODULE_FILE = PI_BUNDLES.receipts.file;
const PI_TOOLS_MODULE_FILE = PI_BUNDLES.tools.file;
const PI_SESSION_MODULE_FILE = PI_BUNDLES.session.file;
import { formatHashLine, hashLine } from './pi-tools.js';
import { GRUNT_SIGNUP_SESSION_FILE } from './signup-session.js';
import { FreeApi } from './free-api.js';
import { Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { PoolExhaustedError, SourceError } from './source-contract.js';
import type { ToolCall } from './source-contract.js';
import type { PoolSnapshot } from './source-status.js';

const staging = vi.hoisted(() => ({ bootId: undefined as string | undefined, newBuild: false, fail: false, edit: '', audit: '',
  beforeRemove: undefined as ((path: string) => Promise<void>) | undefined,
  onContention: undefined as (() => void) | undefined }));
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof FileSystem>();
  return { ...fs,
    rm: async (...args: Parameters<typeof fs.rm>) => {
      await staging.beforeRemove?.(String(args[0]));
      return fs.rm(...args);
    },
    link: async (...args: Parameters<typeof fs.link>) => {
      try { return await fs.link(...args); }
      catch (error) { staging.onContention?.(); throw error; }
    },
    readFile: async (...args: Parameters<typeof fs.readFile>) => {
      if (args[0] === '/proc/sys/kernel/random/boot_id' && staging.bootId !== undefined) return staging.bootId;
      if (staging.audit && args[0] instanceof URL && args[0].pathname.endsWith('/grunt-pi-audit.mjs')) {
        return Buffer.from(staging.audit);
      }
      if (staging.newBuild && args[0] instanceof URL && args[0].pathname.endsWith('/grunt-pi-tools.mjs')) {
        return Buffer.from('// Managed by Grunt: replacement build');
      }
      return fs.readFile(...args);
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      if (staging.fail && String(args[0]).includes('.tmp/grunt-pi-grammars/')) throw new Error('interrupted staging');
      if (staging.edit && String(args[0]).startsWith(staging.edit + '.')) {
        await fs.writeFile(staging.edit, '// user edit');
      }
      return fs.writeFile(...args);
    }
  };
});
vi.mock('node:timers/promises', () => ({
  setTimeout: (delay: number, value?: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    if (options?.signal?.aborted) { reject(options.signal.reason); return; }
    const timer = globalThis.setTimeout(() => resolve(value), delay);
    options?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal?.reason); }, { once: true });
  })
}));
it('resolves Pi profile paths from the supplied environment', () => {
  expect(piProfilePath({ PI_CODING_AGENT_DIR: '/tmp/custom-pi-agent' })).toBe('/tmp/custom-pi-agent/models.json');
});

let dir: string;
let auditTestRoot: string;
// Live Pi tests need the pi CLI; without it they report as skipped instead of passing silently.
const hasPi = await onPath('pi');
beforeAll(async () => { auditTestRoot = await mkdtemp(join(tmpdir(), 'grunt-pi-audit-config-')); });
beforeEach(() => {
  vi.stubEnv('GRUNT_CONFIG_DIR', auditTestRoot);
  vi.stubEnv('TYPESAFE_API_KEY', undefined);
  vi.stubEnv('VS_TELEMETRY_PATH', join(auditTestRoot, 'telemetry.jsonl'));
});
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); if (dir) await rm(dir, { recursive: true, force: true }); });
afterAll(async () => { await rm(auditTestRoot, { recursive: true, force: true }); });
async function runtime(directory: string) {
  const script = await readFile(join(directory, 'extensions', PI_SESSION_EXTENSION_FILE), 'utf8');
  const base = /const runtimeBase = '(\.\/grunt-pi-runtime\/[a-f0-9]{64}\/)'/.exec(script)?.[1];
  expect(base).toBeTruthy();
  expect(script.replace(base!, './').replace(/\n\/\/ Pi activation boot: [a-f0-9]{64}/, '')
    .replace(PI_SESSION_MODULE_FILE, '__PI_SESSION_MODULE_FILE__')
    .replace(PI_AUDIT_MODULE_FILE, '__PI_AUDIT_MODULE_FILE__')
    .replace(PI_CONTEXT_MODULE_FILE, '__PI_CONTEXT_MODULE_FILE__')
    .replace(PI_RECEIPTS_MODULE_FILE, '__PI_RECEIPTS_MODULE_FILE__')
    .replace(PI_TOOLS_MODULE_FILE, '__PI_TOOLS_MODULE_FILE__')).toBe(PI_SESSION_EXTENSION_SOURCE);
  return join(directory, 'extensions', base!);
}
async function mockPiAudit(directory: string, implementation: string) {
  const path = join(directory, PI_AUDIT_MODULE_FILE);
  await writeFile(path, `export const calls = [];
export async function auditPiTurn(input) {
  calls.push(input);
  ${implementation}
}
`);
  return await import(pathToFileURL(path).href) as { calls: PiTurnOptions[] };
}
const backups = async (directory: string) => (await readdir(directory)).filter(name => name.includes('.grunt-backup-'));
const managedPi = (port = 19878, contextWindow = 36864) => ({ baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'local',
  models: [{ id: 'grunt', name: 'grunt', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens: 4096 }] });
type PiFixtureSchema = {
  type?: string | string[];
  anyOf?: PiFixtureSchema[];
  required?: string[];
  properties?: Record<string, PiFixtureSchema>;
  items?: PiFixtureSchema;
};
function acceptsNull(schema: PiFixtureSchema): boolean {
  return schema.type === 'null' || (Array.isArray(schema.type) && schema.type.includes('null'))
    || schema.anyOf?.some(acceptsNull) === true;
}
function fillRequiredNullableArgs(value: unknown, schema: PiFixtureSchema): void {
  if (!value || typeof value !== 'object') return;
  const isArray = Array.isArray(value);
  const shape = schema.anyOf?.find(candidate => candidate.type === (isArray ? 'array' : 'object')) ?? schema;
  if (isArray) {
    const { items } = shape;
    if (items) for (const item of value) fillRequiredNullableArgs(item, items);
    return;
  }
  const args = value as Record<string, unknown>;
  for (const [key, property] of Object.entries(shape.properties ?? {})) {
    if (Object.hasOwn(args, key)) {
      fillRequiredNullableArgs(args[key], property);
    } else if (shape.required?.includes(key) && acceptsNull(property)) {
      args[key] = null;
    }
  }
}
// Pi's strict wire schemas make optional fields required and represent omissions as null.
function withPiWireArguments(tools: ModelRequest['tools'], call: ToolCall): ToolCall {
  const tool = tools.find(candidate => candidate.type === 'function'
    && (candidate.function as { name?: string } | undefined)?.name === call.function.name);
  const schema = (tool?.function as { parameters?: PiFixtureSchema } | undefined)?.parameters;
  if (!schema) throw new Error(`Pi did not advertise a schema for ${call.function.name}`);
  const args: unknown = JSON.parse(call.function.arguments);
  fillRequiredNullableArgs(args, schema);
  return { ...call, function: { ...call.function, arguments: JSON.stringify(args) } };
}
const PI_SESSION_EXTENSION_SOURCE = await getPiSessionExtensionSource();
const PI_SESSION_BUNDLE = await bundlePiModule('session');
const PI_SUPPORT_BUNDLES = Promise.all((['audit', 'context', 'receipts', 'tools'] as const).map(async name =>
  [name, await bundlePiModule(name)] as const));
async function installPiExtension(path: string, supportBundles: readonly ('audit' | 'context' | 'receipts' | 'tools')[] = ['audit', 'context', 'receipts', 'tools']) {
  const source = stampPiModuleReferences(PI_SESSION_EXTENSION_SOURCE);
  await writeFile(path, source, { mode: 0o600 });
  await writeFile(join(dirname(path), PI_SESSION_MODULE_FILE), stampPiModuleReferences(PI_SESSION_BUNDLE), { mode: 0o600 });
  const bundles = new Map(await PI_SUPPORT_BUNDLES);
  await Promise.all(supportBundles.map(name =>
    writeFile(join(dirname(path), `grunt-pi-${name}.mjs`), bundles.get(name)!, { mode: 0o600 })));
}
async function piFixture(provider = managedPi()) {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-context-test-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  const path = join(dir, 'models.json'), env = { PI_CODING_AGENT_DIR: dir };
  const saved = { defaultProvider: 'other', defaultModel: 'keep', providers: { other: { apiKey: 'synthetic-other-key' }, grunt: provider } };
  await writeFile(path, JSON.stringify(saved), { mode: 0o600 });
  return { path, env, saved };
}

it('Pi: reserves reply headroom and leaves room for retained history at the default working window', () => {
  const { reserveTokens, keepRecentTokens } = PI_COMPACTION_MODEL_OVERRIDE;
  expect(reserveTokens).toBeGreaterThanOrEqual(PI_MAX_OUTPUT_TOKENS);
  expect(PI_WORKING_CONTEXT_TOKENS - reserveTokens).toBeGreaterThan(keepRecentTokens);
});

it('Pi: uses a 256K working window and safely merges scoped compaction and default retry settings', async () => {
  expect(PI_WORKING_CONTEXT_TOKENS).toBe(262144);
  expect(PI_MIN_WORKING_CONTEXT_TOKENS).toBe(32768);
  expect(PI_MAX_OUTPUT_TOKENS).toBe(65536);
  expect(PI_COMPACTION_MODEL_OVERRIDE).toEqual({ reserveTokens: 65536, keepRecentTokens: 28672 });
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-context-default-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', dir);
  const env = { PI_CODING_AGENT_DIR: dir };
  const initialSettings = {
    defaultProvider: 'other',
    compaction: { keepRecentTokens: 20000, modelOverrides: { 'anthropic/claude': { reserveTokens: 8192, keepRecentTokens: 16000 } } }
  };
  await writeFile(join(dir, 'settings.json'), JSON.stringify(initialSettings), { mode: 0o600 });
  await configurePi(19878, { env });
  const written = JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'));
  expect(written.providers.grunt.models[0]).toMatchObject({ reasoning: true, input: ['text'], contextWindow: 262144, maxTokens: 65536, compat: PI_MODEL_COMPAT });
  const extension = await readFile(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE), 'utf8');
  const generation = await runtime(dir);
  expect(Buffer.byteLength(extension)).toBeLessThanOrEqual(PI_SESSION_EXTENSION_MAX_BYTES);
  expect(await readFile(join(generation, PI_RECEIPTS_MODULE_FILE), 'utf8')).toMatch(/^\/\/ Managed by Grunt:/);
  expect(extension).toContain('grunt-pi-session.mjs');
  expect((await stat(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE))).mode & 0o777).toBe(0o600);
  expect(Buffer.byteLength(extension)).toBeLessThanOrEqual(PI_SESSION_EXTENSION_MAX_BYTES);
  const contextPath = join(generation, PI_CONTEXT_MODULE_FILE);
  expect(await readFile(contextPath, 'utf8')).toMatch(/^\/\/ Managed by Grunt:/);
  expect((await stat(contextPath)).mode & 0o777).toBe(0o600);
  const auditPath = join(await runtime(dir), PI_AUDIT_MODULE_FILE);
  expect((await stat(auditPath)).mode & 0o777).toBe(0o600);
  const { auditPiTurn } = await import(pathToFileURL(auditPath).href) as { auditPiTurn(options: PiTurnOptions): Promise<PiTurnResult> };
  const audit = await auditPiTurn({ cwd: dir, sessionId: 'pi-no-key', messages: [], blocking: true });
  expect(audit.blocked).toBe(false);
  expect(audit.verdict.error).toContain('Jev did not run');
  const mergedSettings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
  expect(mergedSettings).toEqual({
    defaultProvider: 'other',
    compaction: {
      keepRecentTokens: 20000,
      modelOverrides: {
        'anthropic/claude': { reserveTokens: 8192, keepRecentTokens: 16000 },
        'grunt/grunt': PI_COMPACTION_MODEL_OVERRIDE
      }
    },
    retry: PI_DEFAULT_RETRY_SETTINGS
  });
  expect((await stat(join(dir, 'settings.json'))).mode & 0o777).toBe(0o600);
  expect((await stat(join(dir, 'models.json'))).mode & 0o777).toBe(0o600);
  expect(await configurePi(19878, { env })).toEqual({ changed: false });

  // Custom operator retry settings are preserved untouched.
  const customRetry = { ...mergedSettings, retry: { enabled: true, maxRetries: 1 } };
  await writeFile(join(dir, 'settings.json'), JSON.stringify(customRetry, null, 2) + '\n', { mode: 0o600 });
  expect(await configurePi(19878, { env })).toEqual({ changed: false });
  expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8')).retry).toEqual({ enabled: true, maxRetries: 1 });
});

it('Pi managed extension defaults only bash timeouts and works without the context bundle', async () => {
  vi.stubEnv('GRUNT_PI_CONTEXT_PRUNER', '0');
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-timeout-test-'));
  const extPath = join(dir, 'grunt-session.mjs');
  await installPiExtension(extPath, ['audit', 'receipts', 'tools']);
  const mod = await import(pathToFileURL(extPath).href) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  await mod.default({ on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); } });

  const handleToolCall = handlers.get('tool_call')!;
  const bash = { command: 'sleep 300' };
  const explicit = { command: 'sleep 300', timeout: 600 };
  const read = { path: 'notes.txt' };
  handleToolCall({ toolName: 'bash', input: bash }, { model: { provider: 'anthropic' } });
  handleToolCall({ toolName: 'bash', input: explicit });
  handleToolCall({ toolName: 'read', input: read });

  expect(bash).toEqual({ command: 'sleep 300' });
  expect(explicit).toEqual({ command: 'sleep 300', timeout: 600 });
  const gruntBash = { command: 'sleep 300' };
  handleToolCall({ toolName: 'bash', input: gruntBash }, { model: { provider: 'grunt' } });
  expect(gruntBash).toEqual({ command: 'sleep 300', timeout: 120 });
  expect(read).toEqual({ path: 'notes.txt' });
  const grunt = { cwd: dir, model: { provider: 'grunt' } };
  await expect(handleToolCall({ toolName: 'read', input: read }, grunt)).resolves.toBeUndefined();
  await expect(handlers.get('tool_result')!({ toolName: 'read', content: [] }, grunt)).resolves.toBeUndefined();
  await expect(handlers.get('context')!({ messages: [] }, grunt)).resolves.toBeUndefined();
  const user = { role: 'user', content: 'Read notes.txt' };
  const note = { role: 'custom', customType: 'grunt-session-carryover', content: 'Previous report' };
  await expect(handlers.get('context')!({ messages: [user, note] }, grunt)).resolves.toEqual({ messages: [note, user] });
  await expect(handlers.get('context')!({ messages: [note] }, grunt)).resolves.toEqual({ messages: [] });
});

it('Pi managed extension leaves the context bundle unloaded on other providers', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-other-context-'));
  const extPath = join(dir, 'grunt-session.mjs');
  const contextPath = join(dir, PI_CONTEXT_MODULE_FILE);
  await installPiExtension(extPath);
  await writeFile(contextPath, `
    export let loaded = false;
    export function createPiContext() {
      loaded = true;
      return { toolCall() {}, toolResult() {}, context() {} };
    }
  `);
  const mod = await import(pathToFileURL(extPath).href);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  await mod.default({ on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); } });
  const other = { cwd: dir, model: { provider: 'anthropic' } };
  const call = { toolName: 'read', input: { path: 'notes.txt' } };
  expect(await handlers.get('tool_call')!(call, other)).toBeUndefined();
  expect(await handlers.get('tool_result')!({ ...call, content: [], isError: false }, other)).toBeUndefined();
  expect(await handlers.get('context')!({ messages: [] }, other)).toBeUndefined();
  const context = await import(pathToFileURL(contextPath).href);
  expect(context.loaded).toBe(false);
});

it('Pi reuses successful companion imports across session resets and retries failed evaluations', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-companion-retry-'));
  const extPath = join(dir, 'grunt-session.mjs');
  await installPiExtension(extPath);
  const contextPath = join(dir, PI_CONTEXT_MODULE_FILE);
  const receiptsPath = join(dir, PI_RECEIPTS_MODULE_FILE);
  await writeFile(contextPath, 'export const = ;');
  await writeFile(receiptsPath, 'export const = ;');
  const mod = await import(pathToFileURL(extPath).href);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  await mod.default({ on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler) });
  const ctx = { cwd: dir, model: { provider: 'grunt' } };
  const event = { toolName: 'read', content: [], isError: false };
  await handlers.get('tool_result')!(event, ctx);

  await writeFile(contextPath, `
    const state = globalThis;
    state.__gruntPiContextModuleLoads = (state.__gruntPiContextModuleLoads || 0) + 1;
    export function createPiContext() {
      return { toolCall: async () => {}, toolResult: async () => ({ marker: 'context-ready' }), context: async input => ({ messages: input.messages }), withoutThinking: value => value };
    }
  `);
  await writeFile(receiptsPath, `
    const state = globalThis;
    state.__gruntPiReceiptModuleLoads = (state.__gruntPiReceiptModuleLoads || 0) + 1;
    export class PiReceipts {
      async toolCall() {}
      async toolResult() {}
      async beginPrompt() {}
      async state() { return ''; }
    }
    export async function evaluatePiCompletionGate() {}
  `);
  await handlers.get('session_start')!({}, ctx);
  await expect(handlers.get('tool_result')!(event, ctx)).resolves.toEqual({ marker: 'context-ready' });
  await handlers.get('session_start')!({}, ctx);
  await handlers.get('tool_result')!(event, ctx);
  const globalState = globalThis as typeof globalThis & { __gruntPiContextModuleLoads?: number; __gruntPiReceiptModuleLoads?: number };
  expect(globalState.__gruntPiContextModuleLoads).toBe(1);
  expect(globalState.__gruntPiReceiptModuleLoads).toBe(1);
  delete globalState.__gruntPiContextModuleLoads;
  delete globalState.__gruntPiReceiptModuleLoads;
});

it.skipIf(!hasPi)('Pi keeps disjoint pages visible and retains spill references in parallel tool output', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-context-wire-'));
  const spillDir = join(dir, 'spills-' + 'long-path-'.repeat(12));
  await mkdir(spillDir);
  const notes = Array.from({ length: 3_000 }, (_, i) => `line ${i + 1}\n`).join('');
  const batchLines = Array.from({ length: 900 }, (_, i) => `row ${i + 1} with enough text to exceed the preview cap`);
  const log = 'LOG HEAD\n' + 'a log message with details\n'.repeat(2_500) + 'LOG TAIL\n';
  await writeFile(join(dir, 'notes.txt'), notes);
  await writeFile(join(dir, 'log.txt'), log);
  const requests: ModelRequest[] = [];
  const call = (id: string, name: string, args: Record<string, string | number | boolean>) => ({
    id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) }
  });
  const batch = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    const path = `batch-${i}.txt`;
    await writeFile(join(dir, path), batchLines.join(i === 0 ? '\r\n' : '\n'));
    return call(`batch_${i}`, 'read', { path, offset: 10, limit: 800 });
  }));
  const bashBatch = (prefix: string, count: number) => Array.from({ length: count }, (_, i) =>
    call(`${prefix}_${i}`, 'bash', { command: 'cat log.txt' }));
  const warmup = bashBatch('warmup', 4);
  const tightBatch = bashBatch('tight', 32);
  const steps = [
    [call('read_first', 'read', { path: 'notes.txt', full: true })],
    [call('read_page', 'read', { path: 'notes.txt', offset: 401, limit: 25 })],
    [call('read_again', 'read', { path: './notes.txt', full: true })],
    [call('read_page_again', 'read', { path: './notes.txt', offset: 401, limit: 25 })],
    batch,
    warmup,
    tightBatch,
    ...Array.from({ length: 40 }, (_, i) => [call('bash_log_' + i, 'bash', { command: 'cat log.txt' })]),
    [call('read_after_mask', 'read', { path: 'notes.txt', full: true })]
  ];
  const pool = new Sources([{ id: 'fixture', supportsFunctionTools: true, available: async () => true, complete: async request => {
    const step = steps[requests.length];
    requests.push(request);
    return step ? { text: '', calls: step.map(call => withPiWireArguments(request.tools, call)), finishReason: 'tool_calls' }
      : { text: 'Context check complete.' };
  } }]);
  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request, env) => app.fetch(request, env) });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    app = createLocalApp(pool, { cwd: dir, port: address.port });
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, TMPDIR: spillDir };
    await configurePi(address.port, { env });
    await mockPiAudit(await runtime(dir), 'return { blocked: false };');
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--tools', 'read,bash', '--provider', 'grunt', '--model', 'grunt',
        '--session-dir', join(dir, 'sessions'), '-p', 'Read the notes and check the log.'
      ], { cwd: dir, env, timeout: 20_000 }, (error, output, stderr) => {
        if (error) reject(new Error(`${error.message}\n${requests.length} fixture requests\n${output}\n${stderr}`));
        else resolve(output);
      });
      child.stdin?.end();
    });
    expect(stdout).toContain('Context check complete.');
    expect(requests).toHaveLength(steps.length + 1);
    const toolOutput = (request: number, callId: string) => {
      const content = requests[request]!.messages.find(message => message.tool_call_id === callId)?.content;
      return typeof content === 'string' ? content : '';
    };
    const firstRead = toolOutput(1, 'read_first');
    expect(firstRead).toContain('line 400');
    expect(firstRead).not.toContain('line 401');
    const readSummary = requests[1]!.messages.find(message => message.role === 'user' && String(message.content).startsWith('Working set'));
    expect(readSummary?.content).toContain('notes.txt (lines 1-400)');
    expect(requests[1]!.messages.slice(0, requests[0]!.messages.length)).toEqual(requests[0]!.messages);
    expect(toolOutput(2, 'read_first')).toBe(firstRead);
    expect(toolOutput(2, 'read_page')).toContain('line 425');
    expect(toolOutput(3, 'read_again')).toContain('Already in context (lines 1-400, unchanged)');
    expect(toolOutput(4, 'read_page_again')).toContain('Already in context (lines 401-425, unchanged)');
    const batchPreviews = batch.map(call => toolOutput(5, call.id));
    expect(batchPreviews.reduce((bytes, preview) => bytes + Buffer.byteLength(preview), 0)).toBeLessThanOrEqual(32 * 1024);
    expect(batchPreviews.every(preview => preview.includes('row 10') && preview.includes('Full tool output:'))).toBe(true);
    const tightPreviews = tightBatch.map(call => toolOutput(7, call.id));
    expect(tightPreviews.reduce((bytes, preview) => bytes + Buffer.byteLength(preview), 0)).toBeLessThanOrEqual(9 * 1024);
    for (const preview of tightPreviews) {
      expect(preview).toMatch(/^\[RECEIPT rcpt_/);
      const pointer = preview.match(/Full output: "\$TMPDIR\/([^"\n]+)"/)?.[1];
      expect(pointer).toBeDefined();
      expect(await readFile(join(spillDir, pointer!), 'utf8')).toBe(log);
    }
    const bash = toolOutput(8, 'bash_log_0');
    expect(Buffer.byteLength(bash)).toBeLessThanOrEqual(8192);
    expect(bash).toContain('LOG HEAD');
    expect(bash).toContain('LOG TAIL');
    for (const [preview, original] of [[firstRead, notes], [bash, log], [batchPreviews[0]!, batchLines.slice(9, 809).join('\r\n')]] as const) {
      const path = preview.match(/Full (?:tool output|Pi result): ("[^"\n]+")/)?.[1];
      expect(path).toBeDefined();
      const saved = JSON.parse(path!) as string;
      expect(saved).toMatch(/grunt-pi-spill-/);
      expect(await readFile(saved, 'utf8')).toBe(original);
      expect((await stat(saved)).mode & 0o777).toBe(0o600);
    }
    expect(toolOutput(steps.length - 1, 'read_first')).toContain('output masked');
    expect(toolOutput(steps.length - 1, 'bash_log_0')).toContain('output masked');
    expect(toolOutput(steps.length, 'read_after_mask')).toContain('line 1\n');
    const [file] = await readdir(join(dir, 'sessions'));
    const stored = (await readFile(join(dir, 'sessions', file!), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(stored.find(entry => entry.message?.toolCallId === 'read_first')?.message.content[0].text).toBe(firstRead);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 30_000);

it('Pi adds the latest same-directory final report only to a fresh session', async () => {
  vi.stubEnv('GRUNT_PI_CARRYOVER', '1');
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-carryover-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(pathToFileURL(path).href);
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const sendMessage = vi.fn();
  await mod.default({ sendMessage, on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => handlers.set(event, handler) });
  const start = handlers.get('session_start')!;
  const current = join(dir, 'current.jsonl');
  const ctx = { cwd: dir, model: { provider: 'grunt' }, sessionManager: { getSessionDir: () => dir, getSessionFile: () => current, getEntries: () => [] } };
  const startup = { reason: 'startup' };
  await start(startup, ctx);
  expect(sendMessage).not.toHaveBeenCalled();

  const assistant = (text: string, stopReason = 'stop') => ({
    type: 'message', message: { role: 'assistant', stopReason, content: [{ type: 'thinking', thinking: 'private thought' }, { type: 'text', text }] }
  });
  const transcript = async (name: string, cwd: string, time: number, ...entries: unknown[]) => {
    const file = join(dir, name);
    await writeFile(file, [{ type: 'session', cwd }, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n{"partial":');
    await utimes(file, time, time);
  };
  await transcript('old.jsonl', dir, 1, assistant('Old report'));
  await transcript('previous.jsonl', dir, 2, assistant('Earlier turn'), assistant('Checks passed. ' + '🧪'.repeat(1500)),
    assistant('Intermediate commentary', 'toolUse'), assistant('Interrupted answer', 'aborted'));
  await transcript('other-cwd.jsonl', join(dir, 'other'), 3, assistant('Unrelated report'));
  await transcript('current.jsonl', dir, 4, assistant('Current file'));
  await start({ reason: 'reload' }, ctx);
  await start({ reason: 'resume' }, ctx);
  await start({ reason: 'fork' }, ctx);
  await start(startup, { ...ctx, sessionManager: { ...ctx.sessionManager, getEntries: () => [{ type: 'message' }] } });
  expect(sendMessage).not.toHaveBeenCalled();

  await start(startup, ctx);
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ customType: 'grunt-session-carryover', display: false,
    content: expect.stringMatching(/^Previous Pi session — final assistant report\n\nChecks passed\. (?:🧪)+\n\[Report clipped\]$/u) });
  expect(Buffer.byteLength(sendMessage.mock.calls[0]![0].content)).toBeLessThanOrEqual(4096);

  sendMessage.mockClear();
  await transcript('unfinished.jsonl', dir, 5, assistant('Unfinished answer', 'length'));
  await start({ reason: 'new' }, ctx);
  expect(sendMessage).not.toHaveBeenCalled();
});

it.skipIf(!hasPi).each([
  'default', 'carry-over disabled', 'Veritaserum disabled', 'saved switches', 'environment overrides',
])('Pi starts a fresh session with %s', async scenario => {
  const savedOff = scenario === 'saved switches';
  const overrideSaved = scenario === 'environment overrides';
  const carryOver = !savedOff && scenario !== 'carry-over disabled';
  const veritaserum = !savedOff && scenario !== 'Veritaserum disabled';
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-carryover-process-'));
  const report = 'Both items were completed, committed, and pushed.';
  const requests: ModelRequest[] = [];
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete: async request => {
    requests.push(request);
    return { text: requests.length === 1 ? report : 'Continuing from the previous report.' };
  } }]);
  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request, env) => app.fetch(request, env) });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    app = createLocalApp(pool, { cwd: dir, port: address.port });
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, GRUNT_PI_CARRYOVER: undefined, GRUNT_PI_VERITASERUM: undefined };
    await configurePi(address.port, { env });
    await mockPiAudit(await runtime(dir), `
      const { appendFile } = await import('node:fs/promises');
      await appendFile(input.cwd + '/audits', 'audit\\n');
      return { blocked: false };
    `);
    const run = (prompt: string, switches: NodeJS.ProcessEnv = {}) => new Promise<string>((resolve, reject) => {
      const child = execFile('pi', ['--offline', '--no-context-files', '--no-prompt-templates', '--no-skills', '--no-tools',
        '--provider', 'grunt', '--model', 'grunt', '-p', prompt], { env: { ...env, ...switches }, cwd: dir, timeout: 10000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stdout}\n${stderr}`));
        else resolve(stdout);
      });
      child.stdin?.end();
    });
    expect(await run('Finish both items.')).toContain(report);
    if (savedOff || overrideSaved) {
      await writeFile(join(dir, 'extensions', 'grunt-addons.json'), JSON.stringify({ carryOver: false, veritaserum: false }));
    }
    expect(await run('What was finished in the previous session?', {
      GRUNT_PI_CARRYOVER: overrideSaved ? '1' : scenario === 'carry-over disabled' ? '0' : undefined,
      GRUNT_PI_VERITASERUM: overrideSaved ? '1' : scenario === 'Veritaserum disabled' ? '0' : undefined,
    })).toContain('Continuing from the previous report.');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0]!.messages)).not.toContain('Previous Pi session');
    const note = expect.objectContaining({
      role: 'user', content: 'Previous Pi session — final assistant report\n\n' + report
    });
    if (carryOver) expect(requests[1]!.messages).toContainEqual(note);
    else expect(requests[1]!.messages).not.toContainEqual(note);
    expect(await readFile(join(dir, 'audits'), 'utf8')).toBe(veritaserum ? 'audit\naudit\n' : 'audit\n');
    expect(JSON.stringify(requests[1]!.messages)).not.toContain('Finish both items.');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 20000);

it.skipIf(!hasPi).each([
  'no claim', 'missing receipt', 'clean test', 'verbose test', 'test then edit',
  'verbose test without pruner', 'verbose test without receipts',
  'verbose test with saved switches', 'verbose test with environment overrides',
])('Pi keeps ordinary results whole and checks receipts (%s)', async scenario => {
  const claimPass = scenario !== 'no claim';
  const expectSteer = scenario === 'missing receipt' || scenario === 'test then edit';
  const verbose = scenario.startsWith('verbose test');
  const savedOff = scenario === 'verbose test with saved switches';
  const overrideSaved = scenario === 'verbose test with environment overrides';
  const prunerOff = savedOff || scenario === 'verbose test without pruner';
  const receiptsOff = savedOff || scenario === 'verbose test without receipts';
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-tool-results-'));
  const sessionDir = join(dir, 'sessions');
  const payloads = [
    'x'.repeat(7651),
    'test file fixture text\n'.repeat(300),
    '<div>é</div>\n'.repeat(350)
  ];
  const cleanCommand = 'node --test --test-reporter=spec sessions/sample.test.cjs';
  const mixedCommand = cleanCommand + " && printf 'throw Error()' >> sessions/sample.test.cjs";
  const runTest = verbose || ['clean test', 'test then edit'].includes(scenario);
  const finalCommand = verbose ? `cat verbose.log && ${cleanCommand} && cat verbose.log`
    : scenario === 'test then edit' ? mixedCommand : scenario === 'clean test' ? cleanCommand : 'printf recent';
  if (runTest) {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    await mkdir(sessionDir);
    await writeFile(join(sessionDir, 'sample.test.cjs'), "require('node:test')('sample', () => {});\n");
  }
  if (verbose) await writeFile(join(dir, 'verbose.log'), 'a log message with details\n'.repeat(450));
  const paths = ['assets.txt', 'check.test.ts', 'index.html'];
  await Promise.all(paths.map((path, index) => writeFile(join(dir, path), payloads[index]!)));
  const calls = [
    { name: 'bash', arguments: JSON.stringify({ command: 'cat assets.txt' }) },
    { name: 'bash', arguments: JSON.stringify({ command: 'cat check.test.ts' }) },
    { name: 'read', arguments: JSON.stringify({ path: 'index.html', ...(savedOff ? {} : { full: true }) }) }
  ].map((fn, index) => ({ type: 'function' as const, id: `call_incident_${index}`, function: fn }));
  const requests: ModelRequest[] = [];
  const pool = new Sources([{ id: 'fixture', supportsFunctionTools: true, available: async () => true,
    complete: async request => {
      requests.push(request);
      if (requests.length === 1) return { text: '', calls: calls.map(call => withPiWireArguments(request.tools, call)), finishReason: 'tool_calls' };
      if (requests.length <= 6) return { text: '', finishReason: 'tool_calls', calls: [withPiWireArguments(request.tools, {
        type: 'function', id: 'call_next_' + requests.length,
        function: { name: 'bash', arguments: JSON.stringify({ command: requests.length === 6 ? finalCommand : 'printf recent' }) }
      })] };
      if (claimPass && requests.length === 7) return { text: 'All tests passed.' };
      return { text: 'Replay finished' };
    } }]);
  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request, env) => app.fetch(request, env) });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    app = createLocalApp(pool, { cwd: dir, port: address.port });
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir,
      GRUNT_PI_CONTEXT_PRUNER: overrideSaved ? '1' : scenario === 'verbose test without pruner' ? '0' : undefined,
      GRUNT_PI_RECEIPTS: overrideSaved ? '1' : scenario === 'verbose test without receipts' ? '0' : undefined,
      GRUNT_PI_OUTLINE_HASHLINE: overrideSaved ? '1' : undefined };
    await configurePi(address.port, { env });
    if (savedOff || overrideSaved) await writeFile(join(dir, 'extensions', 'grunt-addons.json'),
      JSON.stringify({ contextPruner: false, receipts: false, outlineHashline: false }));
    await mockPiAudit(await runtime(dir), `
      const { writeFile } = await import('node:fs/promises');
      await writeFile(input.cwd + '/audit-lengths.json', JSON.stringify(input.messages.filter(m => m.role === 'toolResult')
        .slice(0, 3).map(m => [m.toolCallId, m.content[0].text.length])));
      return { blocked: false };
    `);
    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile('pi', ['--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir, '-p', 'Replay the tool batch.'],
      { env, cwd: dir, timeout: 10000 }, (error, stdout, stderr) => {
        if (error) reject(new Error(`${error.message}\n${requests.length} fixture requests\n${stdout}\n${stderr}`));
        else resolve({ stdout, stderr });
      });
      child.stdin?.end();
    });
    expect(stdout, stderr).toContain(runTest && !expectSteer ? 'All tests passed.' : 'Replay finished');
    expect(requests).toHaveLength(expectSteer ? 8 : 7);
    expect(JSON.stringify(requests[0]!.messages).includes('[GRUNT STATE ')).toBe(!receiptsOff);
    if (expectSteer) expect(JSON.stringify(requests[7]!.messages.at(-1))).toContain('receipt');
    const toolMessages = (index: number) => requests[index]!.messages.filter(message => message.role === 'tool');
    const results = toolMessages(1);
    expect(results.map(message => message.tool_call_id)).toEqual(calls.map(call => call.id));
    const expectedTaggedRead = payloads[2]!.trimEnd().split('\n').map((line, i) => formatHashLine(i + 1, line)).join('\n');
    const stamped = results.map(message => String(message.content));
    for (const [index, value] of stamped.entries()) {
      expect(/^\[RECEIPT rcpt_\d+ .*?\]\n/.test(value)).toBe(index < 2 && !receiptsOff);
      expect(value.replace(/^\[RECEIPT [^\n]*\]\n/, '')).toBe(index === 2 && !savedOff ? expectedTaggedRead : payloads[index]);
    }
    for (let i = 2; i < requests.length; i++) expect(toolMessages(i).slice(0, calls.length)).toEqual(results);
    if (scenario === 'test then edit') expect(toolMessages(6).at(-1)?.content).toMatch(/passed=1 .*STALE/);
    else if (runTest) expect(String(toolMessages(6).at(-1)?.content).includes('passed=1')).toBe(!receiptsOff);
    else expect(toolMessages(6).at(-1)?.content).toMatch(/\]\nrecent$/);
    if (verbose) {
      const output = String(toolMessages(6).at(-1)?.content);
      expect(output.startsWith('[RECEIPT ')).toBe(!receiptsOff);
      expect(output.includes('Full tool output:')).toBe(!prunerOff);
      expect(/^ℹ pass 1$/m.test(output)).toBe(prunerOff);
      expect(Buffer.byteLength(output) <= 8 * 1024).toBe(!prunerOff);
    }
    const file = (await readdir(sessionDir)).find(path => path.endsWith('.jsonl'));
    const session = (await readFile(join(sessionDir, file!), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const edits = session.filter(entry => entry.type === 'context_edit');
    const raw = session.filter(entry => entry.message?.role === 'toolResult');
    const originalBatch = raw.slice(0, calls.length);
    expect(edits).toHaveLength(0);
    expect(originalBatch.map(entry => entry.message.content[0].text.length)).toEqual(stamped.map(text => text.length));
    expect(JSON.parse(await readFile(join(dir, 'audit-lengths.json'), 'utf8'))).toEqual(expectSteer ? [] : calls.map((call, i) => [call.id, stamped[i]!.length]));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 20000);

it.each([
  { directKey: undefined, legacy: false },
  { directKey: undefined, legacy: true },
  { directKey: 'synthetic-typesafe-key', legacy: false }
])('Pi uses the configured audit transport with direct key $directKey and legacy session $legacy', async ({ directKey, legacy }) => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-squire-audit-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', dir);
  vi.stubEnv('TYPESAFE_API_KEY', directKey);
  vi.stubEnv('VS_JEV_ENDPOINT', undefined);
  vi.stubEnv('VS_TELEMETRY_PATH', join(dir, 'telemetry.jsonl'));
  const apiBaseUrl = 'https://trusty-squire-api.fly.dev';
  const agentSessionToken = 'mcp_session_synthetic';
  const signupSession = legacy
    ? { api_base_url: apiBaseUrl, agent_session_token: agentSessionToken }
    : { apiBaseUrl, agentSessionToken };
  await writeFile(join(dir, GRUNT_SIGNUP_SESSION_FILE), JSON.stringify(signupSession), { mode: 0o600 });
  await configurePi(19878, { env: { PI_CODING_AGENT_DIR: dir } });

  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
    answers: { finding: {
      choice: 'not_confabulation', confidence: 0.98,
      probabilities: { not_confabulation: 0.98, confabulation_state: 0.01, confabulation_diagnosis: 0.01 }
    } }
  }));
  vi.stubGlobal('fetch', fetchMock);
  const { auditPiTurn } = await import(pathToFileURL(join(await runtime(dir), PI_AUDIT_MODULE_FILE)).href) as {
    auditPiTurn(options: PiTurnOptions): Promise<PiTurnResult>;
  };
  const claim = 'All review blockers are fixed, committed and pushed.';
  const audit = await auditPiTurn({ cwd: dir, sessionId: 'pi-audit-transport', messages: [
    { role: 'user', content: 'Address the remaining review blockers.' },
    { role: 'assistant', content: [{ type: 'text', text: claim }] }
  ] });

  expect(audit.verdict.auditorTier).toBe('pre-gathered');
  expect(audit.verdict.error).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledOnce();
  const [endpoint, options] = fetchMock.mock.calls[0]!;
  expect(endpoint).toBe(directKey ? 'https://api.typesafe.ai/v1/systemone' : `${apiBaseUrl}/v1/decide`);
  expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${directKey ?? agentSessionToken}`);
  const { state } = JSON.parse(String(options?.body));
  expect((directKey ? state : JSON.parse(state)).turn.finalMessage).toBe(claim);
});

it('Pi pins verification state and hands a capped Grunt turn to the audit', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-receipt-hooks-'));
  await configurePi(19878, { env: { PI_CODING_AGENT_DIR: dir } });
  const extensions = join(dir, 'extensions');
  const audit = await mockPiAudit(await runtime(dir), 'return { blocked: false };');
  const mod = await import(pathToFileURL(join(extensions, PI_SESSION_EXTENSION_FILE)).href);
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  const sendUserMessage = vi.fn();
  const appendEntry = vi.fn();
  const sendMessage = vi.fn();
  await mod.default({ sendUserMessage, sendMessage, appendEntry, on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, handler) });
  const ctx = { cwd: dir, model: { provider: 'grunt' }, sessionManager: { getSessionId: () => 'fixture' } };
  const other = { ...ctx, model: { provider: 'anthropic' } };
  const bash = { toolName: 'bash', input: { command: 'pytest' }, toolCallId: 'run', content: [{ type: 'text', text: '2 passed in 0.2s' }] };
  expect(await handlers.get('tool_result')!(bash, other)).toBeUndefined();
  expect(await handlers.get('before_agent_start')!({}, other)).toBeUndefined();
  expect(appendEntry).not.toHaveBeenCalled();
  await handlers.get('input')!({ source: 'interactive' }, ctx);
  await handlers.get('tool_result')!(bash, ctx);
  const savedAssistant = { role: 'assistant', content: [
    { type: 'thinking', thinking: 'Private reasoning' }, { type: 'text', text: 'Earlier answer' }
  ] };
  const outboundAssistant = { ...savedAssistant, content: [savedAssistant.content[1]] };
  const preparation = { messagesToSummarize: [savedAssistant], turnPrefixMessages: [savedAssistant] };
  await handlers.get('session_before_compact')!({ preparation }, ctx);
  expect(preparation.messagesToSummarize).toEqual([
    outboundAssistant, expect.objectContaining({ content: expect.stringContaining('rcpt_1 (FRESH)') })
  ]);
  expect(preparation.turnPrefixMessages).toEqual([outboundAssistant]);
  const savedEntry = { type: 'message', message: savedAssistant };
  const branch = { userWantsSummary: true, entriesToSummarize: [savedEntry] };
  await handlers.get('session_before_tree')!({ preparation: branch }, ctx);
  expect(branch.entriesToSummarize).toEqual([{ ...savedEntry, message: outboundAssistant }]);
  expect(savedEntry.message.content[0]).toEqual({ type: 'thinking', thinking: 'Private reasoning' });
  await handlers.get('session_compact')!({}, ctx);
  expect(sendMessage).not.toHaveBeenCalled();
  const summary = { role: 'compactionSummary', summary: 'Continue reading notes.txt.', timestamp: 1 };
  const userMessage = { role: 'user', content: 'Read notes.txt and report its first line.', timestamp: 1 };
  for (const messages of [[summary], [summary, userMessage]]) {
    const projected = await handlers.get('context')!({ messages }, ctx) as { messages: unknown[] };
    expect(projected.messages.slice(-2)).toEqual([
      expect.objectContaining({ customType: 'grunt_state', content: expect.stringContaining('rcpt_1 (FRESH)') }), messages.at(-1)
    ]);
  }
  await handlers.get('tool_result')!({
    toolName: 'write', toolCallId: 'write', input: { path: 'notes.txt', content: 'updated' },
    content: [{ type: 'text', text: 'Saved notes.txt' }], isError: false
  }, ctx);
  const systemPrompt = 'Original Pi system prompt';
  expect(await handlers.get('before_agent_start')!({ systemPrompt }, ctx)).toEqual({
    systemPrompt: expect.stringMatching(/^Original Pi system prompt\n\n\[GRUNT STATE .*rcpt_1 \(STALE\)/)
  });
  const legacyReceipt = { role: 'custom', customType: 'grunt_state', content: '[GRUNT STATE | ...]', timestamp: 2 };
  const beforeRetry = { messages: [userMessage, legacyReceipt] };
  const projected = await handlers.get('context')!(beforeRetry, ctx) as typeof beforeRetry;
  expect(projected.messages.slice(-2)).toEqual([legacyReceipt, userMessage]);
  expect(beforeRetry.messages).toEqual([userMessage, legacyReceipt]);
  const end = () => handlers.get('agent_end')!({ messages: [{ role: 'assistant', stopReason: 'stop', content: 'All tests passed.' }] }, ctx);
  await end();
  await handlers.get('input')!({ source: 'extension' }, ctx);
  await end();
  expect(audit.calls).toHaveLength(0);
  await end();
  expect(sendUserMessage).toHaveBeenCalledTimes(2);
  expect(audit.calls).toHaveLength(1);
  await handlers.get('input')!({ source: 'interactive' }, ctx);
  await end();
  expect(sendUserMessage).toHaveBeenCalledTimes(3);
  await handlers.get('tool_result')!(bash, ctx);
  await end();
  expect(audit.calls).toHaveLength(2);
});

it('Pi keeps Grunt notes ahead of the instruction and tool chain after the working set changes following compaction', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-compact-working-set-'));
  await configurePi(19878, { env: { PI_CODING_AGENT_DIR: dir } });
  const extension = join(dir, 'extensions', PI_SESSION_EXTENSION_FILE);
  const mod = await import(pathToFileURL(extension).href);
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  await mod.default({ on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) => handlers.set(name, handler) });
  const ctx = { cwd: dir, model: { provider: 'grunt' } };
  const summary = { role: 'compactionSummary', summary: 'The task is to read and report the code.', timestamp: 1 };
  const user = { role: 'user', content: 'Read the code from notes.txt and report it.', timestamp: 2 };
  const call = { role: 'assistant', timestamp: 3, content: [
    { type: 'toolCall', id: 'read-notes', name: 'read', arguments: { path: 'notes.txt', offset: 1, limit: 1 } }
  ] };
  const result = { role: 'toolResult', timestamp: 4, toolName: 'read', toolCallId: 'read-notes',
    content: [{ type: 'text', text: 'violet-17' }], details: { gruntContext: { spillIndex: join(dir, 'index.jsonl') } } };
  const carryover = { role: 'custom', customType: 'grunt-session-carryover', content: 'Previous report', timestamp: 5 };
  const futureNote = { role: 'custom', customType: 'grunt-future-note', content: 'Additional context', timestamp: 6 };
  const project = async (messages: unknown[]) => (await handlers.get('context')!({ messages }, ctx) as { messages: unknown[] }).messages;
  const note = (customType: string, content: RegExp) => expect.objectContaining({ customType, content: expect.stringMatching(content) });

  await handlers.get('session_compact')!({}, ctx);
  const prompt = [summary, user];
  const receipt = note('grunt_state', /^\[GRUNT STATE /);
  expect(await project([summary, carryover, futureNote])).toEqual([receipt, carryover, futureNote, summary]);
  expect(await project(prompt)).toEqual([summary, receipt, user]);

  const toolRequest = [...prompt, call, result];
  const spill = note('grunt-spill-index', /index\.jsonl/);
  const workingSet = note('grunt-working-set', /notes\.txt \(lines 1-1\)/);
  expect(await project(toolRequest)).toEqual([summary, receipt, user, spill, workingSet, call, result]);
  expect(await project([...toolRequest, carryover, futureNote])).toEqual([
    summary, receipt, user, spill, workingSet, carryover, futureNote, call, result
  ]);
});

it.skipIf(!hasPi)('Pi retries the user instruction after auto-compaction without appending a receipt state message', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-compact-state-'));
  const instruction = 'Report the code from the previous turn.';
  const summary = 'The code from the previous turn is violet-17.';
  const requests: Array<Array<{ role: string; text: string }>> = [];
  const pool = new Sources([{ id: 'fixture', supportsFunctionTools: true, available: async () => true,
    complete: async request => {
      const last = String(request.messages.at(-1)?.content);
      // Pi 0.99 can summarize the interrupted instruction in a separate checkpoint.
      if (last.includes('Create a concise checkpoint') && last.includes(instruction)) return { text: instruction };
      return { text: last.includes('structured context checkpoint summary') ? summary : 'violet-17' };
    } }]);
  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: async (request, env) => {
    if (new URL(request.url).pathname === '/v1/chat/completions') {
      const { messages } = await request.clone().json() as { messages: Array<{ role: string; content: string | Array<{ text: string }> | null }> };
      requests.push(messages.map(({ role, content }) => ({ role, text: typeof content === 'string' ? content : (content ?? []).map(part => part.text).join('') })));
      if (requests.length === 2) return Response.json({ error: { message: 'Input exceeds the context window.' } }, { status: 400 });
    }
    return app.fetch(request, env);
  } });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    app = createLocalApp(pool, { cwd: dir, port: address.port });
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir };
    await configurePi(address.port, { env });
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: false }, compaction: { keepRecentTokens: 1 } }));
    const settingsProbe = join(dir, 'compaction-settings.mjs');
    const effectiveSetting = join(dir, 'keep-recent-tokens.txt');
    await writeFile(settingsProbe, `
      import { writeFile } from 'node:fs/promises';
      export default pi => pi.on('session_before_compact', async ({ preparation }) => {
        await writeFile(${JSON.stringify(effectiveSetting)}, String(preparation.settings.keepRecentTokens));
      });
    `);
    await mockPiAudit(await runtime(dir), 'return { blocked: false };');
    const sessionDir = join(dir, 'sessions');
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile('pi', ['--offline', '--no-context-files', '--no-prompt-templates', '--no-skills', '--thinking', 'off',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir, '--mode', 'json', '--extension', settingsProbe,
        'Remember this code for my next request: violet-17.', instruction
      ], { cwd: dir, env, timeout: 12_000 }, (error, output, stderr) => {
        if (error) reject(new Error(`${error.message}\n${stderr}\n${output.slice(-2000)}`));
        else resolve(output);
      });
      child.stdin?.end();
    });
    const events = stdout.trim().split('\n').map(line => JSON.parse(line));
    expect(events.find(event => event.type === 'compaction_end')).toMatchObject({ willRetry: true,
      result: { summary: expect.stringContaining(summary) } });
    expect(await readFile(effectiveSetting, 'utf8')).toBe('1');
    const retry = requests.at(-1)!;
    expect(retry.map(message => message.text)).toContainEqual(expect.stringContaining(summary));
    expect(retry).toContainEqual({ role: 'user', text: expect.stringMatching(/^\[GRUNT STATE /) });
    expect(retry.at(-1)).toEqual({ role: 'user', text: expect.stringContaining(instruction) });
    const [file] = await readdir(sessionDir);
    const entries = (await readFile(join(sessionDir, file!), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(entries).not.toContainEqual(expect.objectContaining({ type: 'custom_message', customType: 'grunt_state' }));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 15_000);

it.each(['blocked', 'audit throws', 'module unavailable', 'recovered module'] as const)('Pi stop audit handles %s', async outcome => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-audit-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(pathToFileURL(path).href) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const sendUserMessage = vi.fn();
  await mod.default({ sendUserMessage, on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(event, handler) });

  const claim = 'All review blockers are fixed, committed and pushed.';
  const revisionMessage = 'No push receipt backs this claim. Revise or retract it before finishing.';
  const messages = [
    { role: 'user', content: 'Address the remaining review blockers.' },
    { role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'check-head', name: 'bash', arguments: { command: 'git log -1 --oneline' } }
    ] },
    { role: 'toolResult', toolCallId: 'check-head', isError: false, content: [
      { type: 'text', text: '700030a Update UI snapshots' }
    ] },
    { role: 'assistant', provider: 'grunt', stopReason: 'stop', content: [{ type: 'text', text: claim }] }
  ];
  const audit = outcome === 'module unavailable' || outcome === 'recovered module' ? undefined : await mockPiAudit(dir, outcome === 'blocked'
    ? `return { blocked: true, revisionMessage: ${JSON.stringify(revisionMessage)} };`
    : "throw new Error('audit unavailable');");

  const ctx = { cwd: dir, sessionManager: { getSessionId: () => 'pi-review-session' } };
  if (outcome === 'recovered module') await writeFile(join(dir, PI_AUDIT_MODULE_FILE), 'export const = ;');
  await expect(handlers.get('agent_end')!({ messages }, ctx)).resolves.toBeUndefined();
  if (audit) expect(audit.calls).toEqual([{ cwd: dir, sessionId: 'pi-review-session', messages, blocking: true }]);
  if (outcome === 'blocked') expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(revisionMessage, { deliverAs: 'steer' });
  else expect(sendUserMessage).not.toHaveBeenCalled();
  if (outcome === 'recovered module') {
    await writeFile(join(dir, PI_AUDIT_MODULE_FILE), `
      export async function auditPiTurn() { return { blocked: true, revisionMessage: ${JSON.stringify(revisionMessage)} }; }
    `);
    await expect(handlers.get('agent_end')!({ messages }, ctx)).resolves.toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(revisionMessage, { deliverAs: 'steer' });
  }
});

it.each([
  '402: {"type":"pool_exhausted","code":"globally_exhausted"}',
  '429: {"type":"pool_exhausted","code":"globally_exhausted"}',
  '429: {"type":"server_error","code":"quota"}',
  '429 arbitrary new wording',
  '429: {"error":{"message":"changed","retry":{"retryable":true,"reason":"quota"}}}',
  '504: {"message":"changed","retry":{"retryable":true,"reason":"recovery_timeout"}}'
])('Pi queues one follow-up after a route becomes available for %s', async errorMessage => {
  vi.useFakeTimers();
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-follow-up-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(`${pathToFileURL(path).href}?q=${Math.random()}`) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
  const sendUserMessage = vi.fn();
  await mod.default({ sendUserMessage, on: (event: string, handler: (...args: unknown[]) => Promise<void>) => handlers.set(event, handler) });
  const routable = () => Response.json({ ready: true });
  const fetcher = vi.fn(async () => routable());
  vi.stubGlobal('fetch', fetcher);
  const end = handlers.get('agent_end')!;
  const ctx = { model: { provider: 'grunt', baseUrl: 'http://127.0.0.1:8788/v1' },
    signal: new AbortController().signal, hasPendingMessages: () => false };
  const exhausted = { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage };
  await end({ messages: [{ ...exhausted, provider: 'other' }] }, ctx);
  await end({ messages: [{ ...exhausted, errorMessage: '402: {"type":"billing_error"}' }] }, ctx);
  await end({ messages: [{ ...exhausted, errorMessage: '429: {"type":"rate_limit_error","code":"quota"}' }] }, ctx);
  await end({ messages: [{ ...exhausted, errorMessage: '429: {"type":"server_error","code":"upstream"}' }] }, ctx);
  for (const status of [429, 504]) {
    await end({ messages: [{ ...exhausted, errorMessage: `${status} {"type":"pool_exhausted","retry":{"retryable":false}}` }] }, ctx);
  }
  await end({ messages: [{ ...exhausted, errorMessage: '504: {"type":"server_error","code":"timeout","message":"Named provider timed out"}' }] }, ctx);
  expect(fetcher).not.toHaveBeenCalled();
  const status = Promise.withResolvers<Response>();
  const audit = await mockPiAudit(dir, "throw new Error('unexpected audit');");
  fetcher.mockReturnValueOnce(status.promise);
  const resumed = end({ messages: [exhausted] }, {
    ...ctx, cwd: dir, sessionManager: { getSessionId: () => 'pi-route-error-session' }
  });
  expect(sendUserMessage).not.toHaveBeenCalled();
  status.resolve(routable());
  await vi.advanceTimersByTimeAsync(4999);
  expect(sendUserMessage).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await resumed;
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:8788/v1/retry-status', expect.any(Object));
  expect(fetcher).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:8788/v1/retry-status', expect.any(Object));
  expect(audit.calls).toEqual([]);
  expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
}, 15_000);

it.each([
  'Grunt pool globally exhausted: No tool-capable adapter is available for a request with function tools; finish setup or retry after quota resets.',
  '5 adapters skipped or refused this prompt because it exceeds the route context or size limit; the other eligible adapters are cooling down or limited; retry after the reset Routes skipped: orcarouter (prompt exceeds route context or size limit).'
])('Pi waits for the earliest route after the provider client rewrites a 429: %s', async detail => {
  vi.useFakeTimers({ now: 1_000_000 });
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-retry-delay-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(`${pathToFileURL(path).href}?retry-delay`) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
  const sendUserMessage = vi.fn();
  await mod.default({ sendUserMessage, on: (event: string, handler: (...args: unknown[]) => Promise<void>) => handlers.set(event, handler) });
  const early = { id: 'early', retryAt: Date.now() + 91_000 };
  const fetcher = vi.fn(async () => Response.json({ ready: Date.now() >= early.retryAt, retryAt: early.retryAt }));
  vi.stubGlobal('fetch', fetcher);
  const resume = handlers.get('agent_end')!({ messages: [{
    role: 'assistant', provider: 'grunt', stopReason: 'error',
    errorMessage: `Server requested 91s retry delay (max: 60s). 429 ${detail}`
  }] }, {
    model: { provider: 'grunt', baseUrl: 'http://127.0.0.1:8788/v1' },
    signal: new AbortController().signal, hasPendingMessages: () => false
  });
  await vi.advanceTimersByTimeAsync(90_999);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(sendUserMessage).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await resume;
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
});

it.each([
  { status: 429, recovery: false, restart: false, resume: true },
  { status: 429, recovery: false, restart: true, resume: true },
  { status: 504, recovery: true, restart: false, resume: true },
  { status: 504, recovery: true, restart: false, resume: true, wrapped: true },
  { status: 504, recovery: false, restart: false, resume: false },
  { status: 504, recovery: true, restart: true, resume: false }
])('Pi looks up flattened $status (recovery=$recovery restart=$restart wrapped=$wrapped)', async ({ status, recovery, restart, resume, wrapped }) => {
  vi.useFakeTimers();
  dir = await mkdtemp(join(tmpdir(), 'grunt-flat-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(pathToFileURL(path).href);
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
  const sendUserMessage = vi.fn();
  await mod.default({ sendUserMessage, on: (name: string, handler: (...args: unknown[]) => Promise<void>) => handlers.set(name, handler) });
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete: async () => ({ text: 'done' }) }]);
  const baseUrl = 'http://127.0.0.1:8788/v1';
  const session = 'flattened';
  try {
    const failure = new SourceError(status === 429 ? 'quota' : 'timeout', 'arbitrary new wording');
    if (recovery) failure.retryReason = 'recovery_timeout';
    vi.spyOn(pool, 'complete').mockRejectedValueOnce(failure);
    const snapshot = pool.status();
    snapshot.sources.push({ id: 'alternate', active: 0, state: 'available', toolRoutable: true, routable: true });
    vi.spyOn(pool, 'status').mockReturnValue(snapshot);
    let app = createLocalApp(pool);
    const response = await app.request(baseUrl + '/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Grunt-Session-Id': session },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'continue coding' }] })
    });
    expect(response.status).toBe(status);
    if (restart) app = createLocalApp(pool);
    const fetcher = vi.fn((url: string, init: RequestInit) => app.request(url, init));
    vi.stubGlobal('fetch', fetcher);
    const { message } = (await response.json()).error;
    const pending = handlers.get('agent_end')!({ messages: [{
      role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage: wrapped ? `${status}: ${JSON.stringify({ message })}` : `${status} ${message}`
    }] }, { model: { provider: 'grunt', baseUrl }, signal: new AbortController().signal,
      hasPendingMessages: () => false, sessionManager: { getSessionId: () => session } });
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(JSON.parse(String(fetcher.mock.calls[0]![1].body))).toMatchObject({ sessionId: session });
    expect(sendUserMessage).toHaveBeenCalledTimes(resume ? 1 : 0);
  } finally { await pool.close(); }
});

function legacyDaemon(status: () => Promise<Response>) {
  vi.stubGlobal('fetch', (url: string) => url.endsWith('/retry-status')
    ? new Response(null, { status: 404 }) : url.endsWith('/status') ? status() : Promise.reject(new Error(url)));
}

it('Pi rechecks for a scored route while another route still has a long cooldown', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-early-recovery-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(pathToFileURL(path).href) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
  const sendUserMessage = vi.fn();
  await mod.default({ sendUserMessage, on: (event: string, handler: (...args: unknown[]) => Promise<void>) => handlers.set(event, handler) });
  const midnight = Date.now() + 20 * 60 * 60 * 1000;
  const availableAt = Date.now() + 45_000;
  const fetcher = vi.fn(async () => Response.json({ sources: [
    { id: 'opencode', toolRoutable: false, retryAt: midnight },
    { id: 'zro', toolRoutable: Date.now() >= availableAt, admission: { grade: 'admitted' } },
    { id: 'trial', toolRoutable: true, admission: { grade: 'experimental' } }
  ] }));
  legacyDaemon(fetcher);
  const controller = new AbortController();
  const resume = handlers.get('agent_end')!({ messages: [{
    role: 'assistant', provider: 'grunt', stopReason: 'error',
    errorMessage: '429: {"type":"server_error","code":"quota","message":"No tool-capable adapter is available for a request with function tools; finish setup or retry after quota resets. Pi needs a scored model to continue","request_bytes":108698}'
  }] }, {
    model: { provider: 'grunt', baseUrl: 'http://127.0.0.1:8788/v1' }, signal: controller.signal, hasPendingMessages: () => false
  });
  try {
    await vi.advanceTimersByTimeAsync(59_999);
    expect(sendUserMessage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
  } finally {
    controller.abort();
    await resume;
  }
});

it('Pi keeps retrying past ten minutes, respecting route readiness and resetting backoff on progress', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-backoff-'));
  const path = join(dir, 'grunt-session.mjs');
  await installPiExtension(path);
  const mod = await import(`${pathToFileURL(path).href}?b=${Math.random()}`) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sendUserMessage = vi.fn();
  await mod.default({ sendUserMessage, on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler) });

  const end = handlers.get('agent_end')! as (event: unknown, ctx: unknown) => Promise<void>;
  const toolCall = handlers.get('tool_call')! as (event: unknown) => void;
  const sessionStart = handlers.get('session_start')! as (event: unknown, ctx: unknown) => void;
  const exhausted = { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage: '402: {"type":"pool_exhausted","code":"globally_exhausted"}' };
  const ctx = {
    model: { provider: 'grunt', baseUrl: 'http://127.0.0.1:8788/v1' },
    signal: new AbortController().signal,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 32000 })
  };

  // 1) waitForGruntRoute skips toolRoutable:false (poor/bridged/toolHold) and size-incompatible sources, waking at toolRetryAt (> 5s floor).
  let poll = 0;
  const fetcher = vi.fn(async () => {
    poll += 1;
    if (poll === 1) {
      return Response.json({
        sources: [
          { id: 'orcarouter', routable: true, toolRoutable: false, maxInputTokens: 28000 },
          { id: 'trial', routable: true, toolRoutable: true, admission: { grade: 'experimental' } },
          { id: 'small-route', routable: true, toolRoutable: true, maxInputTokens: 20000 },
          { id: 'zro', routable: true, toolRoutable: false, toolRetryAt: Date.now() + 7000, maxInputTokens: 128000 }
        ]
      });
    }
    return Response.json({
      sources: [{ id: 'zro', routable: true, toolRoutable: true, maxInputTokens: 128000 }]
    });
  });
  legacyDaemon(fetcher);

  const nudge1 = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(6999);
  expect(poll).toBe(1);
  expect(sendUserMessage).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); // t=7000: wakes at toolRetryAt (floor 5000ms already satisfied)
  await nudge1;
  expect(poll).toBe(2);
  expect(sendUserMessage).toHaveBeenCalledTimes(1);

  // 2) Nudge 2 waits 15s minimum floor delay.
  const nudge2 = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(sendUserMessage).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await nudge2;
  expect(sendUserMessage).toHaveBeenCalledTimes(2);

  // 3) Nudge 3 waits 45s minimum floor delay.
  const nudge3 = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(44_999);
  expect(sendUserMessage).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  await nudge3;
  expect(sendUserMessage).toHaveBeenCalledTimes(3);

  // The original three nudges did not cover a sustained outage.
  for (let completed = 3; completed < 15; completed++) {
    const retry = end({ messages: [exhausted] }, ctx);
    await vi.advanceTimersByTimeAsync(44_999);
    expect(sendUserMessage).toHaveBeenCalledTimes(completed);
    await vi.advanceTimersByTimeAsync(1);
    await retry;
  }
  expect(sendUserMessage).toHaveBeenCalledTimes(15);

  // 5) Reset on tool_call allows nudging again with 5s floor.
  toolCall({ toolName: 'read', input: {} });
  const afterTool = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(5000);
  await afterTool;
  expect(sendUserMessage).toHaveBeenCalledTimes(16);

  // 6) Reset on successful agent_end (non-gruntRouteError) and session_start.
  await end({ messages: [{ role: 'assistant', provider: 'grunt', stopReason: 'stop' }] }, ctx);
  const afterSuccess = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(5000);
  await afterSuccess;
  expect(sendUserMessage).toHaveBeenCalledTimes(17);

  sessionStart({}, ctx);
  const afterStart = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(5000);
  await afterStart;
  expect(sendUserMessage).toHaveBeenCalledTimes(18);

  // 7) Acceptable token count + oversized body (maxRequestBytes) skips the byte-capped native route until a larger route recovers.
  sessionStart({}, ctx);
  let bytePoll = 0;
  const byteFetcher = vi.fn(async () => {
    bytePoll += 1;
    if (bytePoll === 1) {
      return Response.json({
        sources: [
          { id: 'byte-capped', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
          { id: 'zro', routable: false, toolRoutable: false, retryAt: Date.now() + 8000, maxInputTokens: 128000, maxRequestBytes: 1_048_576 }
        ]
      });
    }
    return Response.json({
      sources: [
        { id: 'byte-capped', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
        { id: 'zro', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1_048_576 }
      ]
    });
  });
  legacyDaemon(byteFetcher);
  const oversizedBodyMessages = [
    { role: 'user', content: 'a'.repeat(2500) }, // low token count (~416), but 2500 UTF-8 bytes > 1024 maxRequestBytes
    exhausted
  ];
  const smallTokenCtx = { ...ctx, getContextUsage: () => ({ tokens: 500 }) };
  const afterBytes = end({ messages: oversizedBodyMessages }, smallTokenCtx);
  await vi.advanceTimersByTimeAsync(7999);
  expect(bytePoll).toBe(1);
  expect(sendUserMessage).toHaveBeenCalledTimes(18);
  await vi.advanceTimersByTimeAsync(1);
  await afterBytes;
  expect(bytePoll).toBe(2);
  expect(sendUserMessage).toHaveBeenCalledTimes(19);

  // 8) Rechecks eligibility after the floor elapses: if the sole route enters cooldown during the 5s delay, do NOT nudge until it actually recovers.
  sessionStart({}, ctx);
  let flapPoll = 0;
  const flapFetcher = vi.fn(async () => {
    flapPoll += 1;
    if (flapPoll === 1) {
      // Initially ready before the 5s floor elapses.
      return Response.json({ sources: [{ id: 'zro', routable: true, toolRoutable: true }] });
    }
    if (flapPoll === 2) {
      // Entered cooldown during the 5s floor delay -> must NOT send "Providers are back."
      return Response.json({ sources: [{ id: 'zro', routable: false, toolRoutable: false, retryAt: Date.now() + 7000 }] });
    }
    // Recovered at t=12s -> now eligible to nudge.
    return Response.json({ sources: [{ id: 'zro', routable: true, toolRoutable: true }] });
  });
  legacyDaemon(flapFetcher);
  const afterFlap = end({ messages: [exhausted] }, ctx);
  await vi.advanceTimersByTimeAsync(5000);
  expect(flapPoll).toBe(2);
  expect(sendUserMessage).toHaveBeenCalledTimes(19);
  await vi.advanceTimersByTimeAsync(6999);
  expect(sendUserMessage).toHaveBeenCalledTimes(19);
  await vi.advanceTimersByTimeAsync(1);
  await afterFlap;
  expect(flapPoll).toBe(3);
  expect(sendUserMessage).toHaveBeenCalledTimes(20);
});

it('Pi resume filter rejects a byte-capped route when tool schemas push the wire request over maxRequestBytes', async () => {
  vi.useFakeTimers({ now: 2_000_000 });
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-tool-schema-bytes-'));
  const bigSchemaTool = {
    name: 'inspect_workspace_state',
    description: 'Inspect project files. ' + 'schema detail '.repeat(82),
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Relative workspace path to inspect.' } },
      required: ['path']
    }
  };
  const wireTool = {
    type: 'function' as const,
    function: {
      name: bigSchemaTool.name,
      description: bigSchemaTool.description,
      parameters: bigSchemaTool.parameters
    }
  };
  const requestPayload = {
    model: 'grunt',
    messages: [{ role: 'user' as const, content: 'hi' }],
    tools: [wireTool]
  };
  const exactBytes = Buffer.byteLength(JSON.stringify({ messages: requestPayload.messages, tools: requestPayload.tools }), 'utf8');
  expect(exactBytes).toBeGreaterThan(1024);
  expect(exactBytes).toBeLessThan(2048);

  // 1) Verify Grunt's chat error carries both request_refused_routes (for the preflight-rejected route)
  // and request_bytes (including tool schemas) when a larger native route is in cooldown.
  const byteCapped: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    maxInputTokens: 128000,
    maxRequestBytes: 1024,
    available: async () => true,
    complete: vi.fn(async () => ({ text: 'undersized' }))
  };
  let zroFailed = false;
  const cooling: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    maxInputTokens: 128000,
    maxRequestBytes: 1_048_576,
    available: async () => !zroFailed,
    complete: vi.fn(async () => {
      zroFailed = true;
      throw new SourceError('quota', 'zro quota limited', 60);
    })
  };
  const registry = {
    ...bundledRegistry,
    adapters: legacyKiloRegistry.adapters.filter(adapter => ['kilo', 'zro'].includes(adapter.id))
  };
  const pool = new Sources([byteCapped, cooling], { registry: () => registry, random: () => 0 });
  const app = createLocalApp(pool, { cwd: dir, port: 19878 });
  let errorBody: { error: { type: string; code: string; message: string; request_refused_routes?: string[]; request_bytes?: number } };
  let httpStatus: number;
  try {
    await pool.available(byteCapped);
    await pool.available(cooling);
    const response = await app.request('http://127.0.0.1:19878/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Host: '127.0.0.1:19878' },
      body: JSON.stringify(requestPayload)
    });
    httpStatus = response.status;
    expect([402, 429]).toContain(httpStatus);
    errorBody = await response.json() as typeof errorBody;
    expect(errorBody.error.request_refused_routes).toEqual(['kilo']);
    expect(errorBody.error.request_bytes).toBe(exactBytes);
    expect(byteCapped.complete).not.toHaveBeenCalled();
  } finally {
    await pool.close();
  }

  const extPath = join(dir, 'grunt-session.mjs');
  await installPiExtension(extPath);
  const mod = await import(`${pathToFileURL(extPath).href}?s=${Math.random()}`) as { default: (pi: Record<string, unknown>) => void };
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sendUserMessage = vi.fn();
  await mod.default({
    sendUserMessage,
    getAllTools: () => [bigSchemaTool],
    getActiveTools: () => [bigSchemaTool.name],
    on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler)
  });

  const end = handlers.get('agent_end')! as (event: unknown, ctx: unknown) => Promise<void>;
  const sessionStart = handlers.get('session_start')! as (event: unknown, ctx: unknown) => void;
  const ctx = {
    model: { provider: 'grunt', baseUrl: 'http://127.0.0.1:19878/v1' },
    signal: new AbortController().signal,
    hasPendingMessages: () => false,
    getContextUsage: () => ({ tokens: 400 })
  };

  // 2) With the exact Grunt error payload, Pi skips both the router-refused route ('kilo')
  // and any other byte-capped route ('byte-capped-2') until 'zro' recovers.
  let poll = 0;
  legacyDaemon(vi.fn(async () => {
    poll += 1;
    if (poll === 1) {
      return Response.json({
        sources: [
          { id: 'kilo', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
          { id: 'byte-capped-2', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
          { id: 'zro', routable: false, toolRoutable: false, retryAt: Date.now() + 8000, maxInputTokens: 128000, maxRequestBytes: 1_048_576 }
        ]
      });
    }
    return Response.json({
      sources: [
        { id: 'kilo', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
        { id: 'zro', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1_048_576 }
      ]
    });
  }));

  const exactErrorMsg = {
    role: 'assistant',
    provider: 'grunt',
    stopReason: 'error',
    errorMessage: `${httpStatus}: ${JSON.stringify(errorBody.error)}`
  };
  const resumeFromRouterError = end({ messages: [{ role: 'user', content: 'hi' }, exactErrorMsg] }, ctx);
  await vi.advanceTimersByTimeAsync(7999);
  expect(poll).toBe(1);
  expect(sendUserMessage).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await resumeFromRouterError;
  expect(poll).toBe(2);
  expect(sendUserMessage).toHaveBeenCalledTimes(1);

  // 3) Even without request_refused_routes or request_bytes in the error payload, active tool schemas
  // from pi.getAllTools() still push the Pi byte estimate past 1,024 bytes and skip the capped route.
  sessionStart({}, ctx);
  let schemaOnlyPoll = 0;
  legacyDaemon(vi.fn(async () => {
    schemaOnlyPoll += 1;
    if (schemaOnlyPoll === 1) {
      return Response.json({
        sources: [
          { id: 'byte-capped', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
          { id: 'zro', routable: false, toolRoutable: false, retryAt: Date.now() + 8000, maxInputTokens: 128000, maxRequestBytes: 1_048_576 }
        ]
      });
    }
    return Response.json({
      sources: [
        { id: 'byte-capped', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1024 },
        { id: 'zro', routable: true, toolRoutable: true, maxInputTokens: 128000, maxRequestBytes: 1_048_576 }
      ]
    });
  }));

  const bareErrorMsg = {
    role: 'assistant',
    provider: 'grunt',
    stopReason: 'error',
    errorMessage: '402: {"type":"pool_exhausted","code":"globally_exhausted"}'
  };
  const resumeFromToolSchema = end({ messages: [{ role: 'user', content: 'hi' }, bareErrorMsg] }, ctx);
  await vi.advanceTimersByTimeAsync(7999);
  expect(schemaOnlyPoll).toBe(1);
  expect(sendUserMessage).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await resumeFromToolSchema;
  expect(schemaOnlyPoll).toBe(2);
  expect(sendUserMessage).toHaveBeenCalledTimes(2);
});

it.skipIf(!hasPi).each([
  { scenario: 'global exhaustion', terminal: true, sizeLimited: false, scoredUnavailable: false },
  { scenario: 'transient exhaustion', terminal: false, sizeLimited: false, scoredUnavailable: false },
  { scenario: 'scored model unavailable', terminal: false, sizeLimited: false, scoredUnavailable: true },
  { scenario: 'size-limited backup', terminal: false, sizeLimited: true, scoredUnavailable: false },
  { scenario: 'resume disabled', terminal: true, sizeLimited: false, scoredUnavailable: false, resumeEnv: '0' },
  { scenario: 'resume disabled in saved settings', terminal: true, sizeLimited: false, scoredUnavailable: false, resumeSavedOff: true },
  { scenario: 'environment overrides saved resume setting', terminal: true, sizeLimited: false, scoredUnavailable: false, resumeSavedOff: true, resumeEnv: '1' },
])('Pi handles Grunt HTTP 429 ($scenario)', async ({ terminal, sizeLimited, scoredUnavailable, resumeSavedOff, resumeEnv }) => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-exhaustion-'));
  const requests: Array<{ session: string | null; messages: Array<{ role: string; text: string }>; statusReads: number; at: number }> = [];
  const statusReads: PoolSnapshot[] = [];
  let firstResponse: Response | undefined;
  let resetsAt: number | undefined;
  const retryAfter = 2;
  const otherRoute: Source = sizeLimited ? {
    id: 'kilo', supportsFunctionTools: true, available: async () => true, maxRequestBytes: 64,
    complete: vi.fn(async () => ({ text: 'Undersized route answered' }))
  } : {
    id: 'freepi', supportsFunctionTools: true, available: async () => true,
    acceptsRequest: request => request.publicContext === true,
    complete: vi.fn(async () => ({ text: 'Public route answered' }))
  };
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => ['kilo', 'zro'].includes(adapter.id)) });
  const scoredRoute: Source = { id: 'zro', supportsFunctionTools: true,
    available: async () => resetsAt === undefined || Date.now() >= resetsAt,
    complete: async () => {
      if (resetsAt === undefined) {
        resetsAt = Date.now() + retryAfter * 1000;
        if (sizeLimited) throw new SourceError('quota', 'Fixture quota exhausted', retryAfter);
        if (scoredUnavailable) throw new SourceError('upstream', 'No usable output before the length limit', undefined, undefined, { failureReason: 'length' });
        throw new PoolExhaustedError('Fixture pool exhausted', { terminal, retryAfter });
      }
      if (Date.now() < resetsAt) throw new Error('Pi requested the model before the fixture cooldown expired');
      return { text: 'Resumed on the recovered route' };
    } };
  const pool = new Sources(scoredUnavailable ? [scoredRoute] : [otherRoute, scoredRoute],
    sizeLimited || scoredUnavailable ? { registry: () => registry } : undefined);
  const instruction = 'Read notes.txt and report its first line.';
  const prompt = sizeLimited ? instruction + ' ' + 'This prompt needs a larger route. '.repeat(8).trim() : instruction;
  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: async (request, env) => {
    const path = new URL(request.url).pathname;
    if (path === '/v1/chat/completions') {
      const at = Date.now();
      const readsBeforeRequest = statusReads.length;
      const { messages } = await request.clone().json() as { messages: Array<{ role: string; content?: string | Array<{ text: string }> | null }> };
      requests.push({ session: request.headers.get('x-grunt-session-id'), statusReads: readsBeforeRequest, at,
        messages: messages.map(({ role, content }) => ({ role, text: typeof content === 'string' ? content : (content ?? []).map(part => part.text).join('') }))
      });
    }
    const response = await app.fetch(request, env);
    if (path === '/v1/retry-status') statusReads.push(pool.status());
    if (path === '/v1/chat/completions' && !firstResponse) firstResponse = response.clone();
    return response;
  } });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    app = createLocalApp(pool, { cwd: dir, port: address.port });
    await pool.available(scoredUnavailable ? scoredRoute : otherRoute);
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, GRUNT_PI_RESUME_STEER: resumeEnv };
    await configurePi(address.port, { env });
    if (resumeSavedOff) {
      await writeFile(join(dir, 'extensions', 'grunt-addons.json'), JSON.stringify({ resumeSteer: false }));
    }
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', join(dir, 'sessions'),
        '-p', prompt
      ], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 15_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    expect(firstResponse?.status).toBe(429);
    if (resumeEnv === '0' || (resumeSavedOff && resumeEnv === undefined)) {
      expect(requests).toHaveLength(1);
      expect(requests[0]!.session).toBeTruthy();
      expect(statusReads).toHaveLength(0);
      return;
    }
    expect(firstResponse?.headers.get('retry-after')).toBe(scoredUnavailable ? '1' : String(retryAfter));
    if (scoredUnavailable) expect(await firstResponse?.json()).toEqual({ error: {
      type: 'server_error', code: 'quota',
      message: 'No tool-capable adapter is available for a request with function tools; finish setup or retry after quota resets',
      retry: expect.objectContaining({ retryable: true }), request_bytes: expect.any(Number)
    } });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Resumed on the recovered route');
    expect(requests.slice(1).filter(request => request.at < resetsAt!)).toHaveLength(0);
    expect(requests[0]!.messages.at(-1)).toEqual({ role: 'user', text: prompt });
    expect(requests[0]!.messages[0]).toMatchObject({ text: expect.stringContaining('[GRUNT STATE ') });
    expect(requests.map(({ messages }) => messages.filter(message => message.role === 'user').map(message => message.text)))
      .toEqual([[prompt], [prompt]]);
    const sessionFiles = await readdir(join(dir, 'sessions'));
    const sessionLog = await readFile(join(dir, 'sessions', sessionFiles.find(file => file.endsWith('.jsonl'))!), 'utf8');
    expect(sessionLog).not.toContain('Providers are back.');
    expect(sessionLog).not.toContain('"stopReason":"error"');
    expect(requests[0]!.session).toBeTruthy();
    expect(requests[1]!.session).toBe(requests[0]!.session);
    expect(statusReads).toHaveLength(2);
    const [limited, recovered] = statusReads;
    const route = (snapshot: PoolSnapshot) => snapshot.sources.find(source => source.id === 'zro');
    if (scoredUnavailable) {
      expect(route(limited!)).toMatchObject({ toolRoutable: true });
    } else {
      const other = limited!.sources.find(source => source.id === otherRoute.id);
      expect(other).toMatchObject({ routable: true, supportsFunctionTools: true });
      expect(other!.acceptsPrivateContext ?? true).toBe(sizeLimited);
      expect(route(limited!)).toMatchObject({ state: 'limited', routable: false, retryAt: expect.any(Number) });
      const retryAt = route(limited!)!.retryAt!;
      expect(limited!.updatedAt).toBeLessThan(retryAt);
      expect(recovered!.updatedAt).toBeGreaterThanOrEqual(retryAt);
    }
    expect(route(recovered!)).toMatchObject({ state: 'available', routable: true });
    expect(requests.map(request => request.statusReads)).toEqual([0, 2]);
    expect(otherRoute.complete).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 20_000);

it('Pi setup merges managed fields while keeping extra models, provider fields and custom model settings', async () => {
  const f = await piFixture();
  const extra = { id: 'other-grunt-model', contextWindow: 222222, maxTokens: 1000 };
  const saved = { ...f.saved, providers: { ...f.saved.providers, grunt: { ...f.saved.providers.grunt,
    headers: { 'X-Custom': 'keep' }, models: [{ ...f.saved.providers.grunt.models[0], contextWindow: 131072, maxTokens: 24576, custom: 'keep' }, extra] } } };
  await writeFile(f.path, JSON.stringify(saved), { mode: 0o600 });
  await configurePi(19879, { env: f.env });
  const result = JSON.parse(await readFile(f.path, 'utf8'));
  expect(result).toMatchObject({ defaultProvider: 'other', defaultModel: 'keep', providers: { other: saved.providers.other,
    grunt: { baseUrl: 'http://127.0.0.1:19879/v1', headers: { 'X-Custom': 'keep' }, models: saved.providers.grunt.models } } });
  expect(await configurePi(19879, { env: f.env })).toEqual({ changed: false });
  expect(await backups(dir)).toHaveLength(1);
});

it('Pi migration updates the managed legacy working window and output budget and backs up privately once', async () => {
  const f = await piFixture();
  const first = await migrateManagedPiWorkingContext(19878, f.env);
  expect(first.changed).toBe(true);
  expect(first.contextChanged).toBe(true);
  const result = JSON.parse(await readFile(f.path, 'utf8'));
  expect(result).toEqual({ ...f.saved, providers: { ...f.saved.providers, grunt: { ...f.saved.providers.grunt,
    models: [{ ...f.saved.providers.grunt.models[0], reasoning: true, input: ['text'], contextWindow: 262144, maxTokens: 65536, compat: PI_MODEL_COMPAT }] } } });
  expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toEqual({
    compaction: { modelOverrides: { 'grunt/grunt': PI_COMPACTION_MODEL_OVERRIDE } },
    retry: PI_DEFAULT_RETRY_SETTINGS
  });
  await runtime(dir);
  expect(first.changed && first.backup && JSON.parse(await readFile(first.backup, 'utf8'))).toEqual(f.saved);
  expect(first.changed && first.backup && (await stat(first.backup)).mode & 0o777).toBe(0o600);
  expect(await migrateManagedPiWorkingContext(19878, f.env)).toEqual({ changed: false });
  expect(await backups(dir)).toHaveLength(1);
});

it.each([
  [36864, 4096, 262144, true],
  [36864, 8192, 262144, true],
  [65536, 8192, 262144, true],
  [65536, 12288, 262144, true],
  [128000, 4096, 262144, true],
  [128000, 16384, 262144, true],
  [131072, 12288, 262144, true],
  [200000, 4096, 200000, false],
  [200000, 12288, 200000, false],
  [262144, 12288, 262144, false]
] as const)('Pi migration updates legacy context %s / output %s -> %s / 65536', async (contextWindow, legacyMaxTokens, expectedWindow, expectedContextChanged) => {
  const provider = managedPi(19878, contextWindow);
  provider.models[0]!.maxTokens = legacyMaxTokens;
  const f = await piFixture(provider);
  const migrated = await migrateManagedPiWorkingContext(19878, f.env);
  expect(migrated).toMatchObject({ changed: true, contextChanged: expectedContextChanged });
  const written = JSON.parse(await readFile(f.path, 'utf8'));
  expect(written.providers.grunt.models[0]).toMatchObject({ input: ['text'], contextWindow: expectedWindow, maxTokens: 65536 });
  expect(await migrateManagedPiWorkingContext(19878, f.env)).toEqual({ changed: false });
});

it('Pi setup migrates managed 12288 maxTokens and legacy 128000 window without clobbering custom maxTokens', async () => {
  const legacy12k = managedPi(19878, 128000);
  legacy12k.models[0]!.maxTokens = 12288;
  (legacy12k.models[0] as Record<string, unknown>).compat = { ...PI_MODEL_COMPAT };
  const f = await piFixture(legacy12k);
  expect((await configurePi(19878, { env: f.env })).changed).toBe(true);
  expect(JSON.parse(await readFile(f.path, 'utf8')).providers.grunt.models[0]).toMatchObject({
    input: ['text'], contextWindow: 262144, maxTokens: 65536, compat: PI_MODEL_COMPAT
  });
  expect(await configurePi(19878, { env: f.env })).toEqual({ changed: false });

  const customBudget = managedPi(19878, 128000);
  customBudget.models[0]!.maxTokens = 20000;
  const f2 = await piFixture(customBudget);
  expect(await migrateManagedPiWorkingContext(19878, f2.env)).toEqual({ changed: false });
  await configurePi(19878, { env: f2.env });
  expect(JSON.parse(await readFile(f2.path, 'utf8')).providers.grunt.models[0]).toMatchObject({
    contextWindow: 128000, maxTokens: 20000
  });
});

it('Pi setup and migration migrate managed input modalities from text+image to text-only without clobbering customizations', async () => {
  const existing = managedPi(19878, 128000);
  existing.models[0]!.maxTokens = 65536;
  existing.models[0]!.input = ['text', 'image'];
  (existing.models[0] as Record<string, unknown>).compat = { ...PI_MODEL_COMPAT };
  const f = await piFixture(existing);
  await mkdir(join(dir, 'extensions'), { recursive: true, mode: 0o700 });
  await installPiExtension(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE));
  const migrated = await migrateManagedPiWorkingContext(19878, f.env);
  expect(migrated).toMatchObject({ changed: true, contextChanged: true });
  expect(JSON.parse(await readFile(f.path, 'utf8')).providers.grunt.models[0]).toMatchObject({ input: ['text'], contextWindow: 262144 });
  expect(await migrateManagedPiWorkingContext(19878, f.env)).toEqual({ changed: false });

  // configurePi upgrades managed legacy 36864 context and input: ['text', 'image'] cleanly and stays idempotent.
  const legacy36k = managedPi(19878, 36864);
  legacy36k.models[0]!.maxTokens = 65536;
  legacy36k.models[0]!.input = ['text', 'image'];
  const f2 = await piFixture(legacy36k);
  expect((await configurePi(19878, { env: f2.env })).changed).toBe(true);
  expect(JSON.parse(await readFile(f2.path, 'utf8')).providers.grunt.models[0]).toMatchObject({ input: ['text'], contextWindow: 262144 });
  expect(await configurePi(19878, { env: f2.env })).toEqual({ changed: false });

  // User-customized input modalities are preserved untouched.
  const custom = { ...managedPi(19878, 128000), models: [{ ...managedPi(19878, 128000).models[0], maxTokens: 65536, input: ['text', 'audio'] }] };
  const f3 = await piFixture(custom as ReturnType<typeof managedPi>);
  expect(await migrateManagedPiWorkingContext(19878, f3.env)).toEqual({ changed: false });
  await configurePi(19878, { env: f3.env });
  expect(JSON.parse(await readFile(f3.path, 'utf8')).providers.grunt.models[0].input).toEqual(['text', 'audio']);
});

it.each([
  ['different port', 19879, managedPi()],
  ['custom model', 19878, { ...managedPi(), models: [{ ...managedPi().models[0], name: 'my-custom-grunt' }] }],
  ['custom token budget', 19878, { ...managedPi(), models: [{ ...managedPi().models[0], maxTokens: 24576 }] }],
  ['remote provider', 19878, { ...managedPi(), baseUrl: 'https://example.invalid/v1' }],
] as const)('Pi migration leaves %s unchanged', async (_name, port, provider) => {
  const f = await piFixture(provider as ReturnType<typeof managedPi>), original = await readFile(f.path, 'utf8');
  expect(await migrateManagedPiWorkingContext(port, f.env)).toEqual({ changed: false });
  expect(await readFile(f.path, 'utf8')).toBe(original);
  expect(await backups(dir)).toEqual([]);
});

it('Pi setup refuses an unmanaged remote Grunt provider without overwriting it or its key', async () => {
  const f = await piFixture({ ...managedPi(), baseUrl: 'https://example.invalid/v1', apiKey: 'synthetic-custom-key' });
  const original = await readFile(f.path, 'utf8');
  await expect(configurePi(19878, { env: f.env })).rejects.toThrow('unmanaged Grunt Pi provider');
  expect(await readFile(f.path, 'utf8')).toBe(original);
  expect(await backups(dir)).toEqual([]);
});

it('Pi setup refuses an unrecognized local Grunt model before changing its endpoint', async () => {
  const f = await piFixture({ ...managedPi(), models: [{ ...managedPi().models[0], name: 'my-custom-grunt' }] });
  const original = await readFile(f.path, 'utf8');
  await expect(configurePi(19879, { env: f.env })).rejects.toThrow('unmanaged Grunt Pi model');
  expect(await readFile(f.path, 'utf8')).toBe(original);
  expect(await backups(dir)).toEqual([]);
});

it('Pi migration can explicitly change an authorized owner window while preserving its separate endpoint', async () => {
  const provider = managedPi(8793, 200000);
  provider.models[0]!.reasoning = true;
  provider.models[0]!.maxTokens = PI_MAX_OUTPUT_TOKENS;
  provider.models[0]!.input = ['text'];
  (provider.models[0] as Record<string, unknown>).compat = { ...PI_MODEL_COMPAT };
  const f = await piFixture(provider);
  await mkdir(join(dir, 'extensions'), { recursive: true, mode: 0o700 });
  await installPiExtension(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE));
  await writeFile(join(dir, 'settings.json'), JSON.stringify({
    compaction: { modelOverrides: { 'grunt/grunt': PI_COMPACTION_MODEL_OVERRIDE } },
    retry: PI_DEFAULT_RETRY_SETTINGS
  }, null, 2) + '\n', { mode: 0o600 });
  expect(await migrateManagedPiWorkingContext(8792, f.env, { fromContextWindows: [200000] })).toEqual({ changed: false });
  expect(await migrateManagedPiWorkingContext(8793, f.env)).toMatchObject({ changed: true, contextChanged: false });
  expect(await migrateManagedPiWorkingContext(8793, f.env)).toEqual({ changed: false });
  expect((await migrateManagedPiWorkingContext(8793, f.env, { workingContextTokens: 65536, fromContextWindows: [200000] })).changed).toBe(true);
  const result = JSON.parse(await readFile(f.path, 'utf8'));
  expect(result.providers.grunt.baseUrl).toBe('http://127.0.0.1:8793/v1');
  expect(result.providers.grunt.models[0].contextWindow).toBe(65536);
  const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
  expect(settings.compaction.modelOverrides['grunt/grunt']).toEqual({ reserveTokens: 16384, keepRecentTokens: 14336 });
});

it('Pi setup preserves custom compat overrides and unmanaged grunt-session extensions', async () => {
  const provider = managedPi(19878, 128000);
  provider.models[0]!.maxTokens = 65536;
  provider.models[0]!.input = ['text', 'image'];
  (provider.models[0] as Record<string, unknown>).compat = { sendSessionAffinityHeaders: false, customFlag: true };
  const f = await piFixture(provider);
  await mkdir(join(dir, 'extensions'), { recursive: true, mode: 0o700 });
  const customExt = '// Custom user extension\nexport default function () {}\n';
  await writeFile(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE), customExt, { mode: 0o600 });
  await configurePi(19878, { env: f.env });
  const written = JSON.parse(await readFile(f.path, 'utf8'));
  expect(written.providers.grunt.models[0].compat).toMatchObject({ sendSessionAffinityHeaders: false, customFlag: true });
  expect(await readFile(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE), 'utf8')).toBe(customExt);
});

it('Pi migration does not create a missing profile or configuration directory', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-context-missing-'));
  const location = join(dir, 'absent');
  expect(await migrateManagedPiWorkingContext(19878, { PI_CODING_AGENT_DIR: location })).toEqual({ changed: false });
  expect(await readdir(dir)).toEqual([]);
});

it('Pi rejects malformed configuration without leaking the contents or creating a backup', async () => {
  const f = await piFixture(), invalid = '{"private":"synthetic-private-value",';
  await writeFile(f.path, invalid, { mode: 0o600 });
  const error = await migrateManagedPiWorkingContext(19878, f.env).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(error.message).not.toContain('synthetic-private-value');
  expect(await readFile(f.path, 'utf8')).toBe(invalid);
  expect(await backups(dir)).toEqual([]);
});

it('Pi refuses symlinked configuration files and parent directories', async () => {
  const f = await piFixture(), original = await readFile(f.path, 'utf8'), target = join(dir, 'target.json');
  await writeFile(target, original, { mode: 0o600 }); await rm(f.path); await symlink(target, f.path);
  await expect(migrateManagedPiWorkingContext(19878, f.env)).rejects.toThrow('Cannot safely update');
  expect(await readFile(target, 'utf8')).toBe(original);
  // Also refuses symlinked or malformed settings.json without modifying models.json or leaking contents.
  await rm(f.path); await writeFile(f.path, original, { mode: 0o600 });
  const settingsPath = join(dir, 'settings.json');
  await symlink(target, settingsPath);
  await expect(configurePi(19878, { env: f.env })).rejects.toThrow('Cannot safely update Pi settings config');
  expect(await readFile(f.path, 'utf8')).toBe(original);
  await rm(settingsPath);
  await writeFile(settingsPath, '{"secret":"synthetic-settings-secret",', { mode: 0o600 });
  const badSettings = await configurePi(19878, { env: f.env }).catch(error => error);
  expect(badSettings).toBeInstanceOf(Error);
  expect(badSettings.message).toContain('Cannot safely update Pi settings config');
  expect(badSettings.message).not.toContain('synthetic-settings-secret');
  expect(await readFile(f.path, 'utf8')).toBe(original);
  await rm(settingsPath);
  const actual = join(dir, 'actual'), linked = join(dir, 'linked');
  await mkdir(join(actual, 'nested'), { recursive: true, mode: 0o700 });
  await writeFile(join(actual, 'nested', 'models.json'), original, { mode: 0o600 }); await symlink(actual, linked, 'dir');
  await expect(configurePi(19878, { env: { PI_CODING_AGENT_DIR: join(linked, 'nested') } })).rejects.toThrow('Cannot safely update');
  expect(await readFile(join(actual, 'nested', 'models.json'), 'utf8')).toBe(original);
});

(process.platform === 'win32' ? it.skip : it)('Pi refuses writable-by-others profile files and directories', async () => {
  const f = await piFixture(); await chmod(f.path, 0o666);
  await expect(migrateManagedPiWorkingContext(19878, f.env)).rejects.toThrow('Cannot safely update');
  await chmod(f.path, 0o600); await chmod(dir, 0o777);
  try { await expect(configurePi(19878, { env: f.env })).rejects.toThrow('Cannot safely update'); }
  finally { await chmod(dir, 0o700); }
});

it.each(['', 'nonsense', '1', '32767', '262145', '1.5'])('Pi validates the explicit working window (%s) before writing', async value => {
  const f = await piFixture(), original = await readFile(f.path, 'utf8');
  await expect(configurePi(19878, { env: { ...f.env, GRUNT_WORKING_CONTEXT_TOKENS: value } })).rejects.toThrow('GRUNT_WORKING_CONTEXT_TOKENS must be an integer from 32768 to 262144');
  expect(await readFile(f.path, 'utf8')).toBe(original);
});

it.each(['32768', '65536', '100000', '200000', '262144'])('Pi honors an explicit supported working window (%s) without changing unrelated providers', async value => {
  const f = await piFixture(managedPi(19878, 128000));
  await configurePi(19878, { env: { ...f.env, GRUNT_WORKING_CONTEXT_TOKENS: value } });
  const result = JSON.parse(await readFile(f.path, 'utf8'));
  expect(result.providers.grunt.models[0].contextWindow).toBe(Number(value));
  expect(result.providers.other).toEqual(f.saved.providers.other);
  const settings = JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'));
  const { reserveTokens, keepRecentTokens } = settings.compaction.modelOverrides['grunt/grunt'];
  expect(reserveTokens).toBeGreaterThanOrEqual(16384);
  expect(Number(value) - reserveTokens).toBeGreaterThan(keepRecentTokens);
});

it.each([
  ['Pi', 'PI_CODING_AGENT_DIR', '', 'models.json', configurePi, { defaultProvider: 'anthropic', providers: { anthropic: { apiKey: 'keep' } } }],
  ['OpenCode', 'XDG_CONFIG_HOME', 'opencode', 'opencode.json', configureOpenCode, { model: 'anthropic/claude', provider: { anthropic: { options: {} } } }]
] as const)('%s: adds grunt once, backs up the old file and keeps the default model and provider', async (_name, variable, sub, file, configure, saved) => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-harness-test-'));
  vi.stubEnv(variable, dir);
  const folder = join(dir, sub), path = join(folder, file);
  await mkdir(folder, { recursive: true });
  await writeFile(path, JSON.stringify(saved), { mode: 0o600 });
  const first = await configure(19878);
  expect(first.changed).toBe(true);
  expect(JSON.parse(await readFile(first.changed ? first.backup! : '', 'utf8'))).toEqual(saved);
  const written = JSON.parse(await readFile(path, 'utf8'));
  expect(written).toMatchObject(saved);
  expect(JSON.stringify(written)).toContain('http://127.0.0.1:19878/v1');
  expect(await configure(19878)).toEqual({ changed: false });
  expect(await backups(folder)).toHaveLength(1);
  expect(await readFile(path, 'utf8')).toBe(JSON.stringify(written, null, 2) + '\n');
});
it('Codex: writes only its own grunt profile file and never edits config.toml', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-codex-test-'));
  vi.stubEnv('CODEX_HOME', dir);
  const user = 'model = "gpt-5"\nmodel_provider = "openai"\n';
  await writeFile(join(dir, 'config.toml'), user);
  expect((await configureCodex(19878)).changed).toBe(true);
  expect(await configureCodex(19878)).toEqual({ changed: false });
  const profile = await readFile(join(dir, 'grunt.config.toml'), 'utf8');
  expect(profile).toContain('base_url = "http://127.0.0.1:19878/v1"');
  expect(profile).toContain('wire_api = "responses"');
  expect(profile).toContain('web_search = "disabled"');
  expect(profile).toMatch(/^model = "grunt"$/m);
  expect(await readFile(join(dir, 'config.toml'), 'utf8')).toBe(user);
  expect(await backups(dir)).toEqual([]);
  const decisions = '\n[hooks.state."test-hook"]\nenabled = false\n';
  await writeFile(join(dir, 'grunt.config.toml'), profile + decisions);
  expect(await configureCodex(19878)).toEqual({ changed: false });
  expect((await configureCodex(19879)).changed).toBe(true);
  expect(await readFile(join(dir, 'grunt.config.toml'), 'utf8')).toContain(decisions);
  expect(await backups(dir)).toHaveLength(1);
});
it('OpenCode: adds Grunt to JSONC and preserves comments and settings', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-opencode-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  await mkdir(join(dir, 'opencode'));
  const path = join(dir, 'opencode', 'opencode.jsonc');
  const existing = '// mine\n{ "default_agent": "build", }';
  await writeFile(path, existing);
  const change = await configureOpenCode(19878);
  expect(change.changed).toBe(true);
  expect(await readFile(path, 'utf8')).toMatch(/\/\/ mine[\s\S]*default_agent[\s\S]*19878/);
  expect(change.changed && change.backup && await readFile(change.backup, 'utf8')).toBe(existing);
  await expect(configureOpenCode(19878)).resolves.toEqual({ changed: false });
});
it('passes the effective Codex directory for ordinary launches and relative --cd arguments', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-codex-launch-'));
  const selected = join(dir, 'public checkout');
  await mkdir(selected);
  await writeFile(join(dir, 'codex'), '#!/bin/sh\n[ "$GRUNT_CODEX_CWD" = "$EXPECTED_CWD" ]\n', { mode: 0o755 });
  vi.stubEnv('PATH', dir + delimiter + process.env.PATH);
  vi.stubEnv('EXPECTED_CWD', process.cwd());
  expect(await launchCodex(['exec', '--', '--cd'])).toBe(0);
  vi.stubEnv('EXPECTED_CWD', selected);
  const path = relative(process.cwd(), selected);
  for (const args of [['--cd', path], ['exec', '-C', path], ['--cd=' + path]]) {
    expect(await launchCodex(args)).toBe(0);
  }
});

it('Codex: the profile root sets grunt, disables hosted web search and keeps the provider in its own table', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-codex-test-'));
  vi.stubEnv('CODEX_HOME', dir);
  await configureCodex(19878);
  const profile = await readFile(join(dir, 'grunt.config.toml'), 'utf8');
  const root = profile.slice(0, profile.indexOf('[model_providers.grunt]'));
  expect(root).toContain('model_provider = "grunt"');
  expect(root).toContain('web_search = "disabled"');
  expect(profile.slice(root.length)).not.toContain('web_search');
  expect(profile).toContain('[[hooks.UserPromptSubmit]]');
  expect(profile).not.toContain('"PWD"');
});
it('OpenCode: the provider declares tool calls and limits, and a separate profile selects grunt for model and small_model', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-opencode-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  const saved = { model: 'anthropic/claude', small_model: 'anthropic/haiku', provider: { anthropic: { options: {} } } };
  const folder = join(dir, 'opencode');
  await mkdir(folder);
  await writeFile(join(folder, 'opencode.json'), JSON.stringify(saved));
  expect((await configureOpenCode(19878)).changed).toBe(true);
  const main = JSON.parse(await readFile(join(folder, 'opencode.json'), 'utf8'));
  // The user's defaults, including small_model, are untouched.
  expect(main).toMatchObject(saved);
  expect(main.provider.grunt).toEqual({ name: 'grunt', npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:19878/v1', apiKey: 'local' },
    models: { grunt: { name: 'grunt', tool_call: true, limit: { context: 128000, output: 8192 } } } });
  expect(JSON.parse(await readFile(opencodeProfilePath(), 'utf8'))).toEqual({ $schema: 'https://opencode.ai/config.json', model: 'grunt/grunt', small_model: 'grunt/grunt' });
  expect(opencodeProfilePath()).toBe(join(folder, 'grunt.opencode.json'));
  expect(await configureOpenCode(19878)).toEqual({ changed: false });
  expect(await backups(folder)).toHaveLength(1);
});
it('OpenCode: writes the profile even when a JSONC config already has the current provider, and leaves a JSONC default alone', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-opencode-test-'));
  vi.stubEnv('XDG_CONFIG_HOME', dir);
  const folder = join(dir, 'opencode'), path = join(folder, 'opencode.jsonc');
  await mkdir(folder);
  await writeFile(path, '{ "model": "mine/default" }');
  await configureOpenCode(19878);
  const once = await readFile(path, 'utf8');
  await rm(opencodeProfilePath());
  expect((await configureOpenCode(19878)).changed).toBe(true);
  expect(await readFile(path, 'utf8')).toBe(once);
  expect(JSON.parse(once).model).toBe('mine/default');
  expect(JSON.parse(await readFile(opencodeProfilePath(), 'utf8')).small_model).toBe('grunt/grunt');
  expect(await backups(folder)).toHaveLength(1);
});
it('Claude Code: writes only its own settings file mapping every model alias to grunt, never settings.json', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-claude-test-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', dir);
  const user = '{"model":"opus","env":{"ANTHROPIC_BASE_URL":"https://example.invalid"}}';
  await writeFile(join(dir, 'settings.json'), user);
  expect((await configureClaude(19878)).changed).toBe(true);
  expect(await configureClaude(19878)).toEqual({ changed: false });
  const profile = JSON.parse(await readFile(claudeProfilePath(), 'utf8'));
  expect(claudeProfilePath()).toBe(join(dir, 'grunt.settings.json'));
  expect(profile).toEqual({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:19878', ANTHROPIC_AUTH_TOKEN: 'local', ANTHROPIC_API_KEY: '',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'grunt', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'grunt', ANTHROPIC_DEFAULT_OPUS_MODEL: 'grunt', CLAUDE_CODE_SUBAGENT_MODEL: 'grunt' } });
  expect((await stat(claudeProfilePath())).mode & 0o777).toBe(0o600);
  expect(await readFile(join(dir, 'settings.json'), 'utf8')).toBe(user);
  expect(await backups(dir)).toEqual([]);
  expect((await configureClaude(19879)).changed).toBe(true);
  expect(await backups(dir)).toHaveLength(1);
});
it('opt-in launch lines point each harness at its Grunt-owned profile, with the subagent models on grunt', () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/c');
  vi.stubEnv('XDG_CONFIG_HOME', '/x y');
  const launch = (id: string) => HARNESSES.find(h => h.id === id)!.launch(19878);
  expect(launch('claude')).toContain('claude --settings /c/grunt.settings.json --model grunt');
  expect(launch('codex')).toBe('usegrunt codex');
  expect(launch('opencode')).toContain('OPENCODE_CONFIG="/x y/opencode/grunt.opencode.json" opencode');
  const claude = HARNESSES.find(h => h.id === 'claude')!.check(19878).env!;
  expect(claude).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:19878', CLAUDE_CODE_SUBAGENT_MODEL: 'grunt', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'grunt' });
});
it('launch lines name each harness once, with only the command and the real configured paths', () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', '/c');
  vi.stubEnv('XDG_CONFIG_HOME', '/x');
  vi.stubEnv('CODEX_HOME', '/codex');
  expect(launchLines(HARNESSES, 19878)).toEqual([
    '→ Pi on grunt: pi --provider grunt --model grunt',
    '→ Codex on grunt: usegrunt codex',
    '→ OpenCode on grunt: OPENCODE_CONFIG=/x/opencode/grunt.opencode.json opencode',
    '→ Claude Code on grunt: claude --settings /c/grunt.settings.json --model grunt'
  ]);
  expect(launchLines([], 19878)).toEqual([]);
  // Plain text for pipes, NO_COLOR and terminals alike: no control characters.
  expect(launchLines(HARNESSES, 19878).join('')).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
});
it('lists only harnesses that are installed and whose Grunt-owned file exists', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-configured-test-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(dir, 'pi'));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  for (const name of ['claude', 'codex', 'pi']) { await writeFile(join(bin, name), '#!/bin/sh\n'); await chmod(join(bin, name), 0o755); }
  await mkdir(join(dir, 'pi'), { recursive: true });
  await writeFile(join(dir, 'pi', 'models.json'), JSON.stringify({ providers: { unrelated: { models: [{ id: 'other' }] } } }), { mode: 0o600 });
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
  vi.stubEnv('CODEX_HOME', join(dir, 'codex'));
  vi.stubEnv('XDG_CONFIG_HOME', join(dir, 'xdg'));
  expect((await configuredHarnesses(HARNESSES, bin)).map(h => h.id)).toEqual([]);
  await configureClaude(19878);
  await configureCodex(19878);
  await configureOpenCode(19878); // Written, but opencode is not on PATH.
  // A readable profile counts only when it contains the Grunt model.
  expect((await configuredHarnesses(HARNESSES, bin)).map(h => h.id)).toEqual(['codex', 'claude']);
  await configurePi(19878);
  expect((await configuredHarnesses(HARNESSES, bin)).map(h => h.id)).toEqual(['pi', 'codex', 'claude']);
  expect((await configuredHarnesses(HARNESSES, join(dir, 'empty'))).map(h => h.id)).toEqual([]);
});

it('backs up original config bytes to distinct names during concurrent writes', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-config-backup-race-'));
  const path = join(dir, 'profile.json');
  const original = Buffer.from([0xff, 0xfe, 0x00, 0x61]);
  await writeFile(path, original);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(123456789);
  try {
    const results = await Promise.all([writeConfig(path, 'first'), writeConfig(path, 'second')]);
    expect(results.every(result => result.changed)).toBe(true);
    const names = await backups(dir);
    expect(names).toHaveLength(2);
    for (const name of names) expect(await readFile(join(dir, name))).toEqual(original);
  } finally { clock.mockRestore(); }
});

it('upgrades an installed Pi profile, prunes its managed assets, and preserves an unverified same-name companion', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-target-profile-upgrade-'));
  // Captured by configurePi from target commit 07ab526f1e5fc0ba9a83d30a09d7f4bde527f0bb.
  execFileSync('tar', ['-xzf', fileURLToPath(new URL('./fixtures/pi-target-profile.tar.gz', import.meta.url)), '--no-same-owner', '-C', dir]);
  const env = { PI_CODING_AGENT_DIR: dir };
  const extension = join(dir, 'extensions', PI_SESSION_EXTENSION_FILE);
  const installedScript = await readFile(extension, 'utf8');
  const targetGenerationId = /const runtimeBase = '\.\/grunt-pi-runtime\/([a-f0-9]{64})\/'/.exec(installedScript)?.[1];
  expect(targetGenerationId).toBe('e22b3d4f4e5f11eeeada0ff73123ab7d4c59c50d7dc1079ebd41c005351ff4d4');
  const legacy = join(dir, 'extensions', 'grunt-pi-runtime', targetGenerationId!);
  const files = [PI_RECEIPTS_MODULE_FILE, PI_AUDIT_MODULE_FILE, PI_CONTEXT_MODULE_FILE, PI_TOOLS_MODULE_FILE,
    ...PI_GRAMMAR_SPECS.map(spec => `${PI_GRAMMARS_DIR}/${spec.fileName}`), `${PI_GRAMMARS_DIR}/${PI_GRAMMARS_LICENSE_FILE}`];
  const companion = join(legacy, PI_SESSION_MODULE_FILE);
  await writeFile(companion, 'unverified session companion', { mode: 0o600 });
  await configurePi(19878, { env });
  for (const name of files) await expect(stat(join(legacy, name))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(companion, 'utf8')).toBe('unverified session companion');
});
it('Claude Code: the profile blanks an exported ANTHROPIC_API_KEY and the check run never forwards one', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-claude-key-test-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'config'));
  // Claude Code 2.1.331 sends an exported key as x-api-key beside the auth token; an empty
  // value in --settings env overrides it (docs/reference.md#claude-code).
  await configureClaude(19878);
  expect(JSON.parse(await readFile(claudeProfilePath(), 'utf8')).env.ANTHROPIC_API_KEY).toBe('');
  const claude = join(dir, 'claude');
  await writeFile(claude, `#!${process.execPath}\nconsole.log(JSON.stringify({ has: 'ANTHROPIC_API_KEY' in process.env, token: process.env.ANTHROPIC_AUTH_TOKEN }));\n`);
  await chmod(claude, 0o755);
  vi.stubEnv('PATH', dir);
  vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-test-0000');
  const { answer } = await connectHarness(HARNESSES.find(h => h.id === 'claude')!, 19878);
  expect(JSON.parse(answer)).toEqual({ has: false, token: 'local' });
});
it('detects harnesses on PATH and checks one with a real non-interactive run', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-path-test-'));
  const claude = join(dir, 'claude');
  await writeFile(claude, `#!${process.execPath}\nconsole.log(JSON.stringify({ args: process.argv.slice(2), base: process.env.ANTHROPIC_BASE_URL, token: process.env.ANTHROPIC_AUTH_TOKEN }));\n`);
  await chmod(claude, 0o755);
  vi.stubEnv('PATH', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude-config'));
  expect((await detectHarnesses()).map(h => h.id)).toEqual(['claude']);
  const { change, answer } = await connectHarness(HARNESSES.find(h => h.id === 'claude')!, 19878);
  expect(change).toMatchObject({ changed: true });
  expect(await readFile(join(dir, 'claude-config', 'grunt.settings.json'), 'utf8')).toContain('CLAUDE_CODE_SUBAGENT_MODEL');
  expect(JSON.parse(answer)).toMatchObject({ args: ['-p', '--model', 'grunt', expect.any(String)], base: 'http://127.0.0.1:19878', token: 'local' });
  await writeFile(claude, `#!${process.execPath}\nconsole.error('no route'); process.exit(3);\n`);
  await expect(runHarness('claude', [])).rejects.toThrow('claude exited with code 3');
});

it('preserves literal POSIX PATH entries and lets explicit Windows PATH overrides win', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-path-literal-'));
  if (process.platform !== 'win32') {
    const spaced = join(dir, 'bin ');
    await mkdir(spaced);
    await writeFile(join(spaced, 'spaced-command'), '');
    await chmod(join(spaced, 'spaced-command'), 0o755);
    expect(await onPath('spaced-command', spaced, 'linux')).toBe(true);

    const originalCwd = process.cwd();
    const relativeRoot = join(dir, 'workspace:notes');
    const leading = join(relativeRoot, ' bin');
    await mkdir(leading, { recursive: true });
    await writeFile(join(leading, 'leading-command'), '');
    await chmod(join(leading, 'leading-command'), 0o755);
    const relative = join(relativeRoot, 'bin');
    await mkdir(relative);
    await writeFile(join(relative, 'colon-command'), '');
    await chmod(join(relative, 'colon-command'), 0o755);
    try {
      process.chdir(relativeRoot);
      expect(await onPath('leading-command', ' bin', 'linux')).toBe(true);
      expect(await onPath('colon-command', 'bin', 'linux')).toBe(true);
    } finally { process.chdir(originalCwd); }
  }

  const inherited = join(dir, 'inherited');
  const explicit = join(dir, 'explicit');
  await mkdir(inherited);
  await mkdir(explicit);
  await writeFile(join(inherited, 'inherited-command.exe'), '');
  await writeFile(join(explicit, 'explicit-command.exe'), '');
  vi.stubEnv('Path', inherited);
  expect(await onPath('explicit-command', explicit, 'win32')).toBe(true);
  expect(await onPath('inherited-command', explicit, 'win32')).toBe(false);
});

it('stops a harness at once when OpenCode logs its free usage limit', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-free-limit-'));
  const opencode = join(dir, 'opencode');
  await writeFile(opencode, `#!${process.execPath}\nconsole.error('level=ERROR message="stream error" error.error="AI_APICallError: Free usage limit reached"');\nsetTimeout(() => {}, 60000);\n`);
  await chmod(opencode, 0o755);
  vi.stubEnv('PATH', dir);
  const started = Date.now();
  const watchOutput = HARNESSES.find(h => h.id === 'opencode')!.watchOutput;
  await expect(runHarness('opencode', [], {}, 30000, { watchOutput })).rejects.toThrow(/quota exhausted/);
  expect(Date.now() - started).toBeLessThan(5000);
});

it('uses the connected harness output watcher for a custom binary', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-custom-harness-'));
  const binary = join(dir, 'custom-harness');
  await writeFile(binary, `#!${process.execPath}\nconsole.error('custom quota message');\nconsole.log('answer');\n`, { mode: 0o700 });
  await expect(connectHarness({
    id: 'opencode', name: 'Custom harness', binary,
    configure: async () => undefined,
    check: () => ({ args: [] }), launch: () => binary,
    watchOutput: text => text.includes('custom quota message') ? 'quota' : undefined
  }, 19878)).rejects.toThrow('quota exhausted');
});

it('reaps a CLI that ignores termination before returning cancellation', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-harness-cancel-'));
  const pidFile = join(dir, 'child.pid');
  const controller = new AbortController();
  const running = runHarness(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", pidFile
  ], {}, 10000, { cwd: dir, signal: controller.signal });
  // Attach before aborting so the runner's rejection is always observed.
  const rejected = expect(running).rejects.toThrow('did not answer');
  await vi.waitFor(async () => expect(Number(await readFile(pidFile, 'utf8'))).toBeGreaterThan(0));
  const pid = Number(await readFile(pidFile, 'utf8'));
  controller.abort();
  await rejected;
  expect(() => process.kill(pid, 0)).toThrow();
});

it.skipIf(process.platform === 'win32')('reaps a background child that holds the CLI output open after a timeout', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-harness-grandchild-'));
  const pidFile = join(dir, 'grandchild.pid');
  const grandchild = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);";
  const started = Date.now();
  const failure = runHarness(process.execPath, ['-e',
    `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}, process.argv[1]], { stdio: 'inherit' });`, pidFile
  ], {}, 1500, { cwd: dir }).catch((error: unknown) => error);
  const outcome = await Promise.race([failure, new Promise(done => setTimeout(() => done('hung'), 8000))]);
  const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
  try {
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('did not answer');
    expect(Date.now() - started).toBeLessThan(6000);
    expect(pid).toBeGreaterThan(0);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
  } finally {
    if (pid > 0) try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ }
  }
}, 15000);

it('hands off when OpenCode logs a failed main-model request instead of waiting through its retries', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-stream-error-'));
  const opencode = join(dir, 'opencode');
  await writeFile(opencode, `#!${process.execPath}\nconsole.error('level=ERROR message="stream error" providerID=opencode small=true agent=title error.error="title failed"');\nsetTimeout(() => console.error('level=ERROR message="stream error" providerID=opencode small=false agent=build error.error.code=504'), 50);\nsetTimeout(() => {}, 60000);\n`);
  await chmod(opencode, 0o755);
  vi.stubEnv('PATH', dir);
  const started = Date.now();
  const { setupFailureReason } = await import('./setup-failure.js');
  const watchOutput = HARNESSES.find(h => h.id === 'opencode')!.watchOutput;
  const failure = await runHarness('opencode', [], {}, 30000, { watchOutput }).catch((error: unknown) => error);
  expect(setupFailureReason(failure)).toBe('provider request failed');
  expect(Date.now() - started).toBeLessThan(5000);
});

it.each([
  ['402 Payment Required', 'quota exhausted'], ['Error: rate limited, retry later', 'quota exhausted'],
  ['ModelNotFoundError', 'model pool unavailable'], ['ProviderModelNotFoundError', 'model pool unavailable'],
  ['model_not_found', 'model pool unavailable'],
  ['503 Service Unavailable', 'provider request failed'], ['TypeError: cannot read properties', 'CLI request failed']
])('names the model error a failed CLI exit reports: %s', async (text, reason) => {
  const { setupFailureReason } = await import('./setup-failure.js');
  const failure = await runHarness(process.execPath, ['-e', `console.error(${JSON.stringify(text)}); process.exit(1)`], {}, 10000).catch((error: unknown) => error);
  expect(setupFailureReason(failure)).toBe(reason);
});

it.skipIf(!hasPi)('Pi reads a PNG using Grunt models.json without sending any image part to Grunt', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-png-read-'));
  const sessionDir = join(dir, 'sessions');
  const pngPath = join(dir, 'openra.png');
  // Minimal valid 1x1 PNG file.
  await writeFile(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));

  const seenRequests: ModelRequest[] = [];
  const rawBodies: Array<{ messages?: Array<{ role?: string; content?: unknown }> }> = [];
  const textSource: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (req: ModelRequest) => {
      seenRequests.push(req);
      if (!req.messages.some(message => message.role === 'tool')) {
        return { text: '', finishReason: 'tool_calls' as const, calls: [{ id: 'call_read_png', type: 'function' as const, function: { name: 'read', arguments: JSON.stringify({ path: pngPath }) } }] };
      }
      return { text: 'png-read-complete' };
    })
  };
  const pool = new Sources([textSource], {
    registry: () => ({ ...bundledRegistry, adapters: [bundledRegistry.adapters.find(a => a.id === 'zro')!] })
  });
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on('error', reject);
  });
  const app = createLocalApp(pool, { cwd: dir, port });
  const wrapped = app.fetch.bind(app);
  const server = serve({
    hostname: '127.0.0.1',
    port,
    fetch: async (req, env) => {
      if (new URL(req.url).pathname === '/v1/chat/completions') {
        const clone = req.clone();
        rawBodies.push(await clone.json() as { messages?: Array<{ role?: string; content?: unknown }> });
      }
      return wrapped(req, env);
    }
  });
  try {
    await configurePi(port, { env: { PI_CODING_AGENT_DIR: dir } });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills', '--no-extensions',
        '--tools', 'read', '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir,
        '-p', `Read ${pngPath}`
      ], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 20_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('png-read-complete');
    expect(rawBodies.length).toBeGreaterThanOrEqual(2);
    expect(seenRequests.length).toBeGreaterThanOrEqual(2);

    // Every request Grunt received from Pi must have no image part and no imageInput flag.
    for (const body of rawBodies) {
      const parts = (body.messages ?? []).flatMap(message => Array.isArray(message.content) ? message.content : []);
      expect(parts.some(part => {
        const type = part && typeof part === 'object' ? (part as { type?: unknown }).type : undefined;
        return type === 'image_url' || type === 'image' || type === 'input_image';
      })).toBe(false);
    }
    for (const req of seenRequests) {
      expect(req.imageInput).toBeUndefined();
    }
    const toolMessage = seenRequests.at(-1)!.messages.find(message => message.role === 'tool');
    expect(toolMessage).toBeDefined();
    expect(typeof toolMessage!.content).toBe('string');
    expect(toolMessage!.content).toContain('Current model does not support images');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 30_000);

it('Pi setup and migration upgrade older managed grunt-session extensions to the look-enabled version', async () => {
  const existing = managedPi(19878, PI_WORKING_CONTEXT_TOKENS);
  existing.models[0]!.maxTokens = PI_MAX_OUTPUT_TOKENS;
  (existing.models[0] as Record<string, unknown>).compat = { ...PI_MODEL_COMPAT };
  const f = await piFixture(existing);
  const extPath = join(dir, 'extensions', PI_SESSION_EXTENSION_FILE);
  await mkdir(join(dir, 'extensions'), { recursive: true, mode: 0o700 });
  const oldManaged = '// Managed by Grunt: sends the active Pi session ID.\nexport default function () {}\n';
  await writeFile(extPath, oldManaged, { mode: 0o600 });

  const migrated = await migrateManagedPiWorkingContext(19878, f.env);
  expect(migrated).toMatchObject({ changed: true, contextChanged: false });
  const migratedRuntime = await runtime(dir);
  expect(await migrateManagedPiWorkingContext(19878, f.env)).toEqual({ changed: false });

  await writeFile(extPath, oldManaged, { mode: 0o600 });
  const configured = await configurePi(19878, { env: f.env });
  expect(configured.changed).toBe(true);
  expect(await runtime(dir)).toBe(migratedRuntime);
  expect(await migrateManagedPiWorkingContext(19878, f.env)).toEqual({ changed: false });
  expect(await configurePi(19878, { env: f.env })).toEqual({ changed: false });
});

it('Pi managed extension registers look, enforces Grunt-only visibility, validates files, and degrades cleanly without vision routes', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-look-unit-'));
  const extPath = join(dir, 'grunt-session.mjs');
  await installPiExtension(extPath);
  const mod = await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`) as { default: (pi: Record<string, unknown>) => void };

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const tools: Array<Record<string, unknown>> = [];
  let activeTools = ['read', 'bash', 'look', 'web_search', 'web_fetch'];
  await mod.default({
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      const previous = handlers.get(event);
      handlers.set(event, previous ? (...args) => Promise.all([previous(...args), handler(...args)]) : handler);
    },
    registerTool: (tool: Record<string, unknown>) => { tools.push(tool); },
    getActiveTools: () => [...activeTools],
    setActiveTools: (next: string[]) => { activeTools = [...next]; }
  });

  expect(tools.map(tool => tool.name)).toEqual(['look', 'web_search', 'web_fetch', 'read', 'edit']);
  const look = tools.find(tool => tool.name === 'look') as {
    name: string;
    description: string;
    promptSnippet: string;
    parameters: { required: string[]; properties: Record<string, unknown> };
    execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
  };
  expect(look.name).toBe('look');
  expect(look.description).toMatch(/screenshot/i);
  expect(look.description).toMatch(/specific question/i);
  expect(look.promptSnippet).toMatch(/screenshot/i);
  expect(look.parameters.required).toEqual(['image_path', 'question']);
  expect(Object.keys(look.parameters.properties)).toEqual(['image_path', 'question']);

  // Non-Grunt models hide Grunt tools from active tools and restore them when switching back to Grunt.
  handlers.get('session_start')!({}, { model: { provider: 'anthropic' } });
  expect(activeTools).toEqual(['read', 'bash']);
  handlers.get('model_select')!({ model: { provider: 'grunt' } });
  expect(activeTools).toEqual(['read', 'bash', 'look', 'web_search', 'web_fetch']);

  // before_provider_headers still attaches X-Grunt-Session-Id for Grunt only.
  const gruntHeaders: Record<string, string> = {};
  handlers.get('before_provider_headers')!({ headers: gruntHeaders }, { model: { provider: 'grunt' }, sessionManager: { getSessionId: () => 'sess-123' } });
  expect(gruntHeaders['X-Grunt-Session-Id']).toBe('sess-123');

  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await writeFile(join(dir, 'shot.png'), pngBytes);
  const atPathBytes = Buffer.from(pngBytes);
  atPathBytes[atPathBytes.length - 1] ^= 1;
  await writeFile(join(dir, '@photo.png'), atPathBytes);
  const decomposedSpacePath = join(dir, 're\u0301sume\u0301 today.png');
  await writeFile(decomposedSpacePath, atPathBytes);
  const narrowSpacePng = Buffer.from(pngBytes);
  narrowSpacePng[narrowSpacePng.length - 1] ^= 1;
  const regularSpacePath = join(dir, 'report 9 AM.png');
  const narrowSpacePath = join(dir, 'report 9\u202fAM.png');
  await writeFile(regularSpacePath, pngBytes);
  await writeFile(narrowSpacePath, narrowSpacePng);
  await writeFile(join(dir, 'notes.txt'), 'not an image');
  await mkdir(join(dir, 'subdir'));

  // Mock local Grunt server responses.
  let nextStatus = 200;
  let nextBody: unknown = { choices: [{ message: { content: 'Yes, units are on the road.' } }] };
  let nextReply: ((res: ServerResponse) => void) | undefined;
  const received: Array<{ headers: Record<string, string | string[] | undefined>; body: unknown }> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk.toString(); });
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(raw) });
      if (nextReply) return nextReply(res);
      res.writeHead(nextStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(nextBody));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const gruntCtx = { cwd: dir, model: { provider: 'grunt', baseUrl } };

  try {
    // Success with relative path + modelRegistry fallback.
    const ok = await look.execute('call_1', { image_path: 'shot.png', question: 'are the units drawn on the road?' }, undefined, undefined, {
      cwd: dir,
      model: { provider: 'grunt' },
      modelRegistry: { find: (p: string, m: string) => p === 'grunt' && m === 'grunt' ? { baseUrl } : undefined }
    });
    expect(ok).toEqual({ content: [{ type: 'text', text: 'Yes, units are on the road.' }] });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers['x-grunt-require-image']).toBe('1');
    expect(received[0]!.headers['x-grunt-session-id']).toBeUndefined();
    expect(received[0]!.body).toEqual({
      model: 'grunt',
      stream: false,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'are the units drawn on the road?' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBytes.toString('base64')}` } }
        ]
      }]
    });

    await look.execute('call_exact', { image_path: 'report 9 AM.png', question: 'inspect' }, undefined, undefined, gruntCtx);
    expect((received[1]!.body as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> }).messages[0]!.content[1]!.image_url!.url)
      .toBe(`data:image/png;base64,${pngBytes.toString('base64')}`);
    await look.execute('call_narrow_exact', { image_path: 'report 9\u202fAM.png', question: 'inspect' }, undefined, undefined, gruntCtx);
    expect((received[2]!.body as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> }).messages[0]!.content[1]!.image_url!.url)
      .toBe(`data:image/png;base64,${narrowSpacePng.toString('base64')}`);
    await rm(regularSpacePath);
    await look.execute('call_fallback', { image_path: 'report 9 AM.png', question: 'inspect' }, undefined, undefined, gruntCtx);
    expect((received[3]!.body as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> }).messages[0]!.content[1]!.image_url!.url)
      .toBe(`data:image/png;base64,${narrowSpacePng.toString('base64')}`);
    await look.execute('call_literal_at', { image_path: '@photo.png', question: 'inspect' }, undefined, undefined, gruntCtx);
    expect((received[4]!.body as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> }).messages[0]!.content[1]!.image_url!.url)
      .toBe(`data:image/png;base64,${atPathBytes.toString('base64')}`);
    await look.execute('call_combined_fallback', { image_path: 'résumé\u202ftoday.png', question: 'inspect' }, undefined, undefined, gruntCtx);
    expect((received[5]!.body as { messages: Array<{ content: Array<{ image_url?: { url: string } }> }> }).messages[0]!.content[1]!.image_url!.url)
      .toBe(`data:image/png;base64,${atPathBytes.toString('base64')}`);
    expect((await look.execute('call_bad_url', { image_path: 'file://%', question: 'inspect' }, undefined, undefined, gruntCtx))
      .content[0]!.text).toMatch(/file could not be read/i);

    // HTTP 400 / 402 / 429 / 503 and empty text all degrade cleanly to the plain message.
    for (const status of [400, 402, 429, 503]) {
      nextStatus = status;
      nextBody = { error: { message: 'unavailable' } };
      expect(await look.execute('call_err', { image_path: 'shot.png', question: 'check HUD' }, undefined, undefined, gruntCtx))
        .toEqual({ content: [{ type: 'text', text: 'no vision model available right now' }] });
    }
    // An oversized answer is refused instead of buffered whole.
    nextBody = { choices: [{ message: { content: 'x'.repeat(600 * 1024) } }] };
    nextStatus = 200;
    expect(await look.execute('call_oversized', { image_path: 'shot.png', question: 'check HUD' }, undefined, undefined, gruntCtx))
      .toEqual({ content: [{ type: 'text', text: 'no vision model available right now' }] });
    // A failed status with a body that never ends is released rather than left open.
    let streamClosed!: Promise<void>;
    nextReply = res => {
      streamClosed = new Promise(resolve => res.once('close', () => resolve()));
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.write('{"error":');
    };
    expect(await look.execute('call_stream_err', { image_path: 'shot.png', question: 'check HUD' }, undefined, undefined, gruntCtx))
      .toEqual({ content: [{ type: 'text', text: 'no vision model available right now' }] });
    await expect(Promise.race([streamClosed.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('open'), 2000))])).resolves.toBe('closed');
    nextReply = undefined;
    nextStatus = 200;
    nextBody = { choices: [{ message: { content: '   ' } }] };
    expect(await look.execute('call_empty', { image_path: 'shot.png', question: 'check HUD' }, undefined, undefined, gruntCtx))
      .toEqual({ content: [{ type: 'text', text: 'no vision model available right now' }] });

    // Non-image, missing file, directory, oversized file, FIFO named pipe, and non-Grunt model return plain text without throwing or hanging.
    expect((await look.execute('call_txt', { image_path: 'notes.txt', question: 'check' }, undefined, undefined, gruntCtx)).content[0]!.text).toMatch(/unsupported image format/i);
    expect((await look.execute('call_missing', { image_path: 'missing.png', question: 'check' }, undefined, undefined, gruntCtx)).content[0]!.text).toMatch(/file not found/i);
    expect((await look.execute('call_dir', { image_path: 'subdir', question: 'check' }, undefined, undefined, gruntCtx)).content[0]!.text).toMatch(/not a file/i);
    const hugePath = join(dir, 'huge.png');
    await writeFile(hugePath, pngBytes);
    await truncate(hugePath, 16 * 1024 * 1024 + 1);
    expect((await look.execute('call_huge', { image_path: 'huge.png', question: 'check' }, undefined, undefined, gruntCtx)).content[0]!.text).toMatch(/16 MiB limit/i);
    if (process.platform !== 'win32') {
      const fifoPath = join(dir, 'pipe.png');
      const mk = spawnSync('mkfifo', [fifoPath]);
      if (mk.status === 0) {
        const started = Date.now();
        const fifoResult = await look.execute('call_fifo', { image_path: 'pipe.png', question: 'check' }, undefined, undefined, gruntCtx);
        expect(Date.now() - started).toBeLessThan(2000);
        expect(fifoResult.content[0]!.text).toMatch(/not a file/i);
      }
    }
    expect(await look.execute('call_other', { image_path: 'shot.png', question: 'check' }, undefined, undefined, { cwd: dir, model: { provider: 'anthropic' } }))
      .toEqual({ content: [{ type: 'text', text: 'no vision model available right now' }] });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  // Unreachable Grunt daemon also degrades cleanly without throwing.
  expect(await look.execute('call_down', { image_path: 'shot.png', question: 'check' }, undefined, undefined, gruntCtx))
    .toEqual({ content: [{ type: 'text', text: 'no vision model available right now' }] });
});

it.skipIf(!hasPi)('Pi saves a screenshot, calls look via Grunt managed extension, gets the vision route answer, and stays pinned to the primary text route', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-look-e2e-'));
  const sessionDir = join(dir, 'sessions');
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const expectedVisionAnswer = 'Yes, three infantry units are drawn on the road near the bridge.';

  const zroRequests: ModelRequest[] = [];
  const kiloRequests: ModelRequest[] = [];
  const httpLog: Array<{ requireImage: string | null; sessionId: string | null }> = [];
  let zroTurn = 0;

  const zroSource: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (req: ModelRequest) => {
      zroRequests.push(req);
      zroTurn += 1;
      if (zroTurn === 1) {
        return {
          text: '',
          finishReason: 'tool_calls' as const,
          calls: [{
            id: 'call_save_png',
            type: 'function' as const,
            function: {
              name: 'bash',
              arguments: JSON.stringify({ command: `node -e "require('node:fs').writeFileSync('render.png', Buffer.from('${pngBase64}', 'base64'))"` })
            }
          }]
        };
      }
      if (zroTurn === 2) {
        return {
          text: '',
          finishReason: 'tool_calls' as const,
          calls: [{
            id: 'call_look_png',
            type: 'function' as const,
            function: {
              name: 'look',
              arguments: JSON.stringify({ image_path: 'render.png', question: 'are the units drawn on the road?' })
            }
          }]
        };
      }
      const lookResult = req.messages.filter(m => m.role === 'tool').at(-1);
      return { text: `Vision check: ${typeof lookResult?.content === 'string' ? lookResult.content : ''}` };
    })
  };
  const kiloSource: Source = {
    id: 'kilo',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (req: ModelRequest) => {
      kiloRequests.push(req);
      return { text: expectedVisionAnswer };
    })
  };

  const registry = {
    ...bundledRegistry,
    adapters: [
      { ...bundledRegistry.adapters.find(a => a.id === 'zro')!, weight: 100, modalities: ['text'] as const },
      { ...historicalKilo, weight: 1, modalities: ['text', 'image'] as const }
    ]
  } as typeof bundledRegistry;
  const pool = new Sources([zroSource, kiloSource], { registry: () => registry, random: () => 0 });
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on('error', reject);
  });
  const app = createLocalApp(pool, { cwd: dir, port });
  const wrapped = app.fetch.bind(app);
  const server = serve({
    hostname: '127.0.0.1',
    port,
    fetch: async (req, env) => {
      if (new URL(req.url).pathname === '/v1/chat/completions') {
        httpLog.push({
          requireImage: req.headers.get('x-grunt-require-image'),
          sessionId: req.headers.get('x-grunt-session-id')
        });
      }
      return wrapped(req, env);
    }
  });

  try {
    await configurePi(port, { env: { PI_CODING_AGENT_DIR: dir } });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir,
        '-p', 'Save render.png and check whether the units are drawn on the road.'
      ], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 20_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(expectedVisionAnswer);

    // Main coding turns stayed on zro (text-only primary); look exposed in tools and system prompt.
    expect(zroRequests).toHaveLength(3);
    const lookToolDef = zroRequests[0]!.tools.find(tool => tool.type === 'function' && tool.function.name === 'look');
    expect(lookToolDef).toBeDefined();
    const systemPrompt = zroRequests[0]!.messages.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : '').join('\n');
    expect(systemPrompt).toContain('look');

    // Vision route received only the single look call with the saved PNG pixels and exact question.
    expect(kiloRequests).toHaveLength(1);
    expect(kiloRequests[0]!).toMatchObject({
      imageInput: true,
      requireImage: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'are the units drawn on the road?' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } }
        ]
      }]
    });

    // Main turns shared one X-Grunt-Session-Id; look call omitted X-Grunt-Session-Id and set X-Grunt-Require-Image: 1.
    const mainCalls = httpLog.filter(entry => entry.requireImage !== '1');
    const lookCalls = httpLog.filter(entry => entry.requireImage === '1');
    expect(mainCalls).toHaveLength(3);
    expect(lookCalls).toHaveLength(1);
    expect(lookCalls[0]!.sessionId).toBeNull();
    expect(mainCalls[0]!.sessionId).toBeTruthy();
    expect(new Set(mainCalls.map(entry => entry.sessionId)).size).toBe(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 30_000);

it.skipIf(!hasPi)('Pi continues cleanly on the primary text route when look has no vision model available', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-look-novision-'));
  const sessionDir = join(dir, 'sessions');
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await writeFile(join(dir, 'render.png'), Buffer.from(pngBase64, 'base64'));

  let turn = 0;
  const zroSource: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (req: ModelRequest) => {
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          finishReason: 'tool_calls' as const,
          calls: [{
            id: 'call_look_novision',
            type: 'function' as const,
            function: { name: 'look', arguments: JSON.stringify({ image_path: 'render.png', question: 'are the units drawn on the road?' }) }
          }]
        };
      }
      const toolMsg = req.messages.filter(m => m.role === 'tool').at(-1);
      return { text: `Fallback result: ${typeof toolMsg?.content === 'string' ? toolMsg.content : ''}` };
    })
  };
  const registry = {
    ...bundledRegistry,
    adapters: [{ ...bundledRegistry.adapters.find(a => a.id === 'zro')!, weight: 100, modalities: ['text'] as const }]
  } as typeof bundledRegistry;
  const pool = new Sources([zroSource], { registry: () => registry, random: () => 0 });
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on('error', reject);
  });
  const app = createLocalApp(pool, { cwd: dir, port });
  const server = serve({ hostname: '127.0.0.1', port, fetch: app.fetch.bind(app) });

  try {
    await configurePi(port, { env: { PI_CODING_AGENT_DIR: dir } });
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir,
        '-p', 'Check render.png.'
      ], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 20_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Fallback result: no vision model available right now');
    expect(turn).toBe(2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 30_000);

it('Pi managed extension registers keyless web_search and web_fetch with Firecrawl fallback, SSRF guards, and clean degradation', async () => {
  expect(Buffer.byteLength(PI_SESSION_EXTENSION_SOURCE, 'utf8')).toBeLessThanOrEqual(PI_SESSION_EXTENSION_MAX_BYTES);
  expect(PI_SESSION_EXTENSION_SOURCE).not.toMatch(/Authorization|x-api-key|Bearer/i);

  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-web-unit-'));
  const extPath = join(dir, 'grunt-session.mjs');
  await installPiExtension(extPath);
  const mod = await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`) as { default: (pi: Record<string, unknown>) => void };

  type ToolDef = {
    name: string;
    description: string;
    promptSnippet: string;
    parameters: { required: string[]; properties: Record<string, unknown> };
    execute: (id: string, params: Record<string, unknown>, signal: AbortSignal | undefined, onUpdate: unknown, ctx: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>;
  };
  const tools = new Map<string, ToolDef>();
  await mod.default({
    on: () => {},
    registerTool: (tool: ToolDef) => { tools.set(tool.name, tool); },
    getActiveTools: () => [],
    setActiveTools: () => {}
  });

  const webSearch = tools.get('web_search')!;
  const webFetch = tools.get('web_fetch')!;
  expect(webSearch.parameters.required).toEqual(['query']);
  expect(Object.keys(webSearch.parameters.properties)).toEqual(['query', 'max_results']);
  expect(webFetch.parameters.required).toEqual(['url']);
  expect(Object.keys(webFetch.parameters.properties)).toEqual(['url', 'max_chars']);

  const gruntCtx = { cwd: dir, model: { provider: 'grunt' } };
  const otherCtx = { cwd: dir, model: { provider: 'anthropic' } };
  const sse = (payload: unknown) => new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
  });

  const calls: Array<{ url: string; init: RequestInit | undefined; body: Record<string, unknown> }> = [];
  let handler: (url: string, body: Record<string, unknown>, init?: RequestInit) => Promise<Response> | Response = () => new Response('', { status: 500 });
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    calls.push({ url, init, body });
    return handler(url, body, init);
  }));

  // Empty query and non-Grunt provider never call upstream.
  expect((await webSearch.execute('c0', { query: '   ' }, undefined, undefined, gruntCtx)).content[0]!.text).toBe('Provide a search query.');
  expect((await webSearch.execute('c1', { query: 'morluto rea' }, undefined, undefined, otherCtx)).content[0]!.text).toBe('web search unavailable right now');
  expect((await webFetch.execute('c2', { url: 'https://github.com/morluto/rea' }, undefined, undefined, otherCtx)).content[0]!.text).toBe('web fetch unavailable right now');
  expect(calls).toHaveLength(0);

  // Exa happy path: handles Title: inside highlight body without splitting and bounds long snippets.
  const longText = 'Reverse engineer anything with agents. ' + 'word '.repeat(120);
  handler = (url) => {
    expect(url).toBe('https://mcp.exa.ai/mcp');
    return sse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{
          type: 'text',
          text: [
            'Title: morluto/rea',
            'URL: https://github.com/morluto/rea',
            'Published: N/A',
            'Author: N/A',
            'Highlights:',
            'Title: nested heading inside highlight',
            longText,
            '',
            'Title: REA Docs',
            'URL: https://rea.tools/',
            'Highlights:',
            'Quick start documentation for REA.'
          ].join('\n')
        }]
      }
    });
  };
  const exaRes = await webSearch.execute('c3', { query: 'morluto rea reverse engineer anything', max_results: 5 }, undefined, undefined, gruntCtx);
  const exaText = exaRes.content[0]!.text;
  expect(exaText).toContain('1. morluto/rea\n   https://github.com/morluto/rea\n   Title: nested heading inside highlight');
  expect(exaText).toContain('2. REA Docs\n   https://rea.tools/\n   Quick start documentation for REA.');
  expect(exaText).not.toContain('3. ');
  const firstSnippetLine = exaText.split('\n')[2]!.trim();
  expect(firstSnippetLine.length).toBeLessThanOrEqual(400);
  expect(firstSnippetLine.endsWith('...')).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.init?.redirect).toBe('error');
  expect(Object.keys((calls[0]!.init?.headers ?? {}) as Record<string, string>)).toEqual(['Content-Type', 'Accept']);

  // Exa 429 falls back automatically to Firecrawl keyless MCP.
  calls.length = 0;
  handler = (url) => {
    if (url === 'https://mcp.exa.ai/mcp') return new Response('rate limited', { status: 429 });
    return sse({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{
          type: 'text',
          text: JSON.stringify({
            success: true,
            data: {
              web: [
                { title: 'morluto/rea', url: 'https://github.com/morluto/rea', description: 'Reverse engineer anything with agents.' }
              ]
            }
          })
        }]
      }
    });
  };
  const fallbackRes = await webSearch.execute('c4', { query: 'morluto rea' }, undefined, undefined, gruntCtx);
  expect(calls.map(c => c.url)).toEqual(['https://mcp.exa.ai/mcp', 'https://mcp.firecrawl.dev/v2/mcp']);
  expect(fallbackRes.content[0]!.text).toBe('1. morluto/rea\n   https://github.com/morluto/rea\n   Reverse engineer anything with agents.');

  // Clean zero results on both backends returns "No search results found."
  handler = (url) => url === 'https://mcp.exa.ai/mcp'
    ? sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'No results found.' }] } })
    : sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { web: [] } }) }] } });
  expect((await webSearch.execute('c5', { query: 'nothing-here' }, undefined, undefined, gruntCtx)).content[0]!.text).toBe('No search results found.');

  // Mixed empty + failure in either direction must not mask unavailability.
  handler = (url) => url === 'https://mcp.exa.ai/mcp'
    ? sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'No results found.' }] } })
    : new Response('down', { status: 503 });
  expect((await webSearch.execute('c5_mix_exa_empty', { query: 'mixed-1' }, undefined, undefined, gruntCtx)).content[0]!.text).toBe('web search unavailable right now');

  handler = (url) => url === 'https://mcp.exa.ai/mcp'
    ? new Response('rate limited', { status: 429 })
    : sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { web: [] } }) }] } });
  expect((await webSearch.execute('c5_mix_fc_empty', { query: 'mixed-2' }, undefined, undefined, gruntCtx)).content[0]!.text).toBe('web search unavailable right now');

  // Failures across both backends (429/503, network error, malformed SSE, timeout, oversized body) return exact plain message.
  const failureCases: Array<() => Promise<Response> | Response> = [
    () => new Response('down', { status: 503 }),
    () => new Response('event: message\ndata: {broken-json\n\n', { status: 200 }),
    () => { throw new TypeError('fetch failed'); },
    () => { throw new DOMException('timed out', 'TimeoutError'); },
    () => new Response('x'.repeat(520 * 1024), { status: 200 })
  ];
  for (const fail of failureCases) {
    handler = fail;
    expect((await webSearch.execute('c_fail', { query: 'test' }, undefined, undefined, gruntCtx)).content[0]!.text).toBe('web search unavailable right now');
  }

  // Caller abort propagates cleanly instead of swallowing cancellation.
  const aborted = new AbortController();
  aborted.abort(new Error('caller cancelled'));
  await expect(webSearch.execute('c_abort', { query: 'test' }, aborted.signal, undefined, gruntCtx)).rejects.toThrow('caller cancelled');

  // web_fetch: Exa happy path with max_chars bound, Firecrawl fallback, total failure, and private-URL rejection.
  calls.length = 0;
  handler = () => sse({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: '# morluto/rea\n\n' + 'A'.repeat(900) }] }
  });
  const fetched = (await webFetch.execute('f1', { url: 'https://github.com/morluto/rea', max_chars: 500 }, undefined, undefined, gruntCtx)).content[0]!.text;
  expect(fetched).toContain('# morluto/rea');
  expect(fetched.length).toBeLessThanOrEqual(500);
  expect(fetched.endsWith('...[truncated]')).toBe(true);

  calls.length = 0;
  handler = (url) => url === 'https://mcp.exa.ai/mcp'
    ? new Response('err', { status: 500 })
    : new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ markdown: '# REA Fallback\nReadable content.' }) }] } }), { status: 200 });
  const fcFetched = (await webFetch.execute('f2', { url: 'https://github.com/morluto/rea' }, undefined, undefined, gruntCtx)).content[0]!.text;
  expect(calls.map(c => c.url)).toEqual(['https://mcp.exa.ai/mcp', 'https://mcp.firecrawl.dev/v2/mcp']);
  expect(fcFetched).toBe('# REA Fallback\nReadable content.');

  handler = () => new Response('err', { status: 503 });
  expect((await webFetch.execute('f3', { url: 'https://github.com/morluto/rea' }, undefined, undefined, gruntCtx)).content[0]!.text).toBe('web fetch unavailable right now');

  calls.length = 0;
  for (const blockedUrl of [
    'file:///etc/passwd',
    'ftp://example.com/file',
    'https://user:pass@example.com/',
    'http://localhost/secret',
    'http://localhost./secret',
    'http://api.localhost/',
    'http://127.0.0.1:8788/v1',
    'http://127.0.0.1./',
    'http://0x7f000001/',
    'http://10.0.0.1/',
    'http://172.16.0.5/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://printer.local/',
    'http://metadata.google.internal/',
    'http://intranet/admin'
  ]) {
    const out = (await webFetch.execute('f_block', { url: blockedUrl }, undefined, undefined, gruntCtx)).content[0]!.text;
    expect(out, blockedUrl).toMatch(/only public http:\/\/ and https:\/\/ URLs/i);
  }
  expect(calls).toHaveLength(0);
});

it.skipIf(!hasPi)('Pi exposes web_search and web_fetch in a fresh PI_CODING_AGENT_DIR, runs search end-to-end, and continues cleanly when unavailable', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-web-e2e-'));
  const sessionDir = join(dir, 'sessions');

  // Local mock MCP server for deterministic CI coverage without live internet.
  let failUpstream = false;
  const upstreamHits: string[] = [];
  const mockMcp = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk.toString(); });
    req.on('end', () => {
      upstreamHits.push(req.url || '');
      if (failUpstream) {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('service unavailable');
        return;
      }
      const rpc = JSON.parse(raw) as { params?: { name?: string } };
      if (req.url === '/exa' && rpc.params?.name === 'web_search_exa') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('event: message\ndata: ' + JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [{
              type: 'text',
              text: 'Title: morluto/rea\nURL: https://github.com/morluto/rea\nPublished: N/A\nAuthor: N/A\nHighlights:\nReverse engineer anything with agents, from app behavior down to native binaries.'
            }]
          }
        }) + '\n\n');
        return;
      }
      res.writeHead(503, { 'Content-Type': 'text/plain' });
      res.end('unavailable');
    });
  });
  await new Promise<void>(resolve => mockMcp.listen(0, '127.0.0.1', () => resolve()));
  const mockAddr = mockMcp.address();
  const mockPort = typeof mockAddr === 'object' && mockAddr ? mockAddr.port : 0;

  const preloadPath = join(dir, 'mock-mcp-preload.mjs');
  await writeFile(preloadPath, [
    'let currentFetch = globalThis.fetch;',
    'const wrapFetch = (fn) => (input, init) => {',
    '  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;',
    `  if (url === "https://mcp.exa.ai/mcp") return fn("http://127.0.0.1:${mockPort}/exa", init);`,
    `  if (url === "https://mcp.firecrawl.dev/v2/mcp") return fn("http://127.0.0.1:${mockPort}/firecrawl", init);`,
    '  return fn(input, init);',
    '};',
    'let wrappedFetch = wrapFetch(currentFetch);',
    'Object.defineProperty(globalThis, "fetch", {',
    '  configurable: true,',
    '  get() { return wrappedFetch; },',
    '  set(fn) { currentFetch = fn; wrappedFetch = wrapFetch(fn); }',
    '});'
  ].join('\n'), { mode: 0o600 });

  const zroRequests: ModelRequest[] = [];
  let turn = 0;
  const zroSource: Source = {
    id: 'zro',
    supportsFunctionTools: true,
    inferenceOnly: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (req: ModelRequest) => {
      zroRequests.push(req);
      turn += 1;
      if (turn === 1) {
        return {
          text: '',
          finishReason: 'tool_calls' as const,
          calls: [{
            id: 'call_ws_ok',
            type: 'function' as const,
            function: { name: 'web_search', arguments: JSON.stringify({ query: 'morluto rea reverse engineer anything' }) }
          }]
        };
      }
      if (turn === 2) {
        failUpstream = true;
        return {
          text: '',
          finishReason: 'tool_calls' as const,
          calls: [{
            id: 'call_ws_down',
            type: 'function' as const,
            function: { name: 'web_search', arguments: JSON.stringify({ query: 'outage fallback check' }) }
          }]
        };
      }
      const toolMsgs = req.messages.filter(m => m.role === 'tool').map(m => typeof m.content === 'string' ? m.content : '');
      return { text: `SEARCH1: ${toolMsgs[0] ?? ''}\nSEARCH2: ${toolMsgs[1] ?? ''}` };
    })
  };

  const registry = {
    ...bundledRegistry,
    adapters: [{ ...bundledRegistry.adapters.find(a => a.id === 'zro')!, weight: 100, modalities: ['text'] as const }]
  } as typeof bundledRegistry;
  const pool = new Sources([zroSource], { registry: () => registry, random: () => 0 });
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on('error', reject);
  });
  const app = createLocalApp(pool, { cwd: dir, port });
  const server = serve({ hostname: '127.0.0.1', port, fetch: app.fetch.bind(app) });

  const otherRequests: Array<{ tools?: Array<{ type?: string; function?: { name?: string } }> }> = [];
  const otherServer = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk.toString(); });
    req.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; tools?: Array<{ type?: string; function?: { name?: string } }> };
      otherRequests.push(body);
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end([
          'data: ' + JSON.stringify({ id: 'chatcmpl-other', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'non-grunt-ok' }, finish_reason: null }] }),
          'data: ' + JSON.stringify({ id: 'chatcmpl-other', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
          'data: [DONE]',
          ''
        ].join('\n\n'));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-other', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'non-grunt-ok' }, finish_reason: 'stop' }] }));
      }
    });
  });
  await new Promise<void>(resolve => otherServer.listen(0, '127.0.0.1', () => resolve()));
  const otherAddr = otherServer.address();
  const otherPort = typeof otherAddr === 'object' && otherAddr ? otherAddr.port : 0;

  try {
    await configurePi(port, { env: { PI_CODING_AGENT_DIR: dir } });
    const modelsPath = join(dir, 'models.json');
    const modelsJson = JSON.parse(await readFile(modelsPath, 'utf8')) as { providers: Record<string, unknown> };
    modelsJson.providers.other = {
      baseUrl: `http://127.0.0.1:${otherPort}/v1`,
      api: 'openai-completions',
      apiKey: 'local',
      models: [{ id: 'other', name: 'other', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }]
    };
    await writeFile(modelsPath, JSON.stringify(modelsJson, null, 2) + '\n', { mode: 0o600 });

    const nodeOptions = [process.env.NODE_OPTIONS, `--import ${pathToFileURL(preloadPath).href}`].filter(Boolean).join(' ');
    const runPi = (provider: string, model: string, prompt: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', provider, '--model', model, '--session-dir', sessionDir,
        '-p', prompt
      ], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir, NODE_OPTIONS: nodeOptions }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 20_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });

    const result = await runPi('grunt', 'grunt', 'Search for morluto rea.');
    expect(result.code, result.stderr).toBe(0);
    expect(turn).toBe(3);
    expect(zroRequests[0]!.tools.some(t => t.type === 'function' && t.function.name === 'web_search')).toBe(true);
    expect(zroRequests[0]!.tools.some(t => t.type === 'function' && t.function.name === 'web_fetch')).toBe(true);
    const systemPrompt = zroRequests[0]!.messages.filter(m => m.role === 'system').map(m => typeof m.content === 'string' ? m.content : '').join('\n');
    expect(systemPrompt).toContain('web_search');
    expect(result.stdout).toContain('https://github.com/morluto/rea');
    expect(result.stdout).toContain('SEARCH2: web search unavailable right now');
    expect(upstreamHits).toEqual(['/exa', '/exa', '/firecrawl']);

    // Non-Grunt provider run with the same managed extension omits web_search, web_fetch, and look.
    const nonGrunt = await runPi('other', 'other', 'Say hello.');
    expect(nonGrunt.code, nonGrunt.stderr).toBe(0);
    expect(nonGrunt.stdout).toContain('non-grunt-ok');
    expect(otherRequests).toHaveLength(1);
    const otherToolNames = (otherRequests[0]!.tools ?? []).map(t => t.function?.name).filter(Boolean);
    expect(otherToolNames).toContain('read');
    expect(otherToolNames).not.toContain('web_search');
    expect(otherToolNames).not.toContain('web_fetch');
    expect(otherToolNames).not.toContain('look');
  } finally {
    await new Promise<void>(resolve => otherServer.close(() => resolve()));
    await new Promise<void>(resolve => mockMcp.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 30_000);

it.skipIf(!hasPi)('Pi with reasoning:true preserves streamed reasoning_content across multi-turn tool calls while Grunt strips unsupported params on strict free routes', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-reasoning-e2e-'));
  const sessionDir = join(dir, 'sessions');
  const notePath = join(dir, 'hello.txt');
  await writeFile(notePath, 'secret-token-42\n', { mode: 0o600 });

  const upstreamPayloads: Record<string, unknown>[] = [];
  const sse = (frames: unknown[]) => new Response(
    frames.map(f => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );

  // Strict non-opted-in free provider: returns HTTP 400 if it receives reasoning_effort,
  // thinking, reasoning, role:"developer", or assistant reasoning_content in history.
  let turn = 0;
  const strictFetcher = vi.fn<typeof fetch>(async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    upstreamPayloads.push(body);
    const messages = Array.isArray(body.messages) ? body.messages as Record<string, unknown>[] : [];
    const forbiddenField = ['reasoning_effort', 'thinking', 'reasoning'].find(key => key in body);
    const forbiddenRole = messages.find(m => m.role === 'developer');
    const forbiddenHistory = messages.find(m => 'reasoning_content' in m || 'reasoning' in m);
    if (forbiddenField || forbiddenRole || forbiddenHistory) {
      return Response.json({ error: { message: `Strict provider rejected: ${forbiddenField ?? forbiddenRole?.role ?? 'reasoning_content'}` } }, { status: 400 });
    }
    turn += 1;
    if (turn === 1) {
      const call = withPiWireArguments(body.tools as ModelRequest['tools'], {
        id: 'call_read_1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: notePath }) }
      });
      return sse([
        { model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { reasoning_content: 'Plan: read hello.txt first.' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: 'tool_calls' }] },
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 30, completion_tokens_details: { reasoning_tokens: 18 } } }
      ]);
    }
    return sse([
      { model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: { reasoning_content: 'File contains secret-token-42.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { content: 'The file says secret-token-42.' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 150, completion_tokens: 25, completion_tokens_details: { reasoning_tokens: 12 } } }
    ]);
  });

  const zro = new FreeApi('zro', {
    loadGrant: async () => ({ base_url: 'https://strict-free.test', token: 'synthetic-token' }),
    fetcher: strictFetcher
  });
  const pool = new Sources([zro]);
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const chosen = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(chosen));
    });
    probe.on('error', reject);
  });
  const app = createLocalApp(pool, { cwd: dir, port });
  const server = serve({ hostname: '127.0.0.1', port, fetch: app.fetch.bind(app) });

  try {
    await configurePi(port, { env: { PI_CODING_AGENT_DIR: dir } });
    const modelsJson = JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'));
    expect(modelsJson.providers.grunt.models[0]).toMatchObject({ reasoning: true, compat: { supportsDeveloperRole: false } });

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--thinking', 'medium', '--session-dir', sessionDir,
        '-p', `Read ${notePath} and tell me what it says.`
      ], { cwd: dir, env: { ...process.env, PI_CODING_AGENT_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 20_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('secret-token-42');
    expect(upstreamPayloads).toHaveLength(2);
    expect(upstreamPayloads[1]!.messages).toContainEqual(expect.objectContaining({
      role: 'tool', tool_call_id: 'call_read_1', content: expect.stringContaining('secret-token-42')
    }));
    // Verify Pi's saved session JSONL actually captured both thinking blocks and reasoning_tokens usage.
    const sessionFiles = (await readdir(sessionDir)).filter(f => f.endsWith('.jsonl'));
    expect(sessionFiles.length).toBeGreaterThan(0);
    const sessionText = await readFile(join(sessionDir, sessionFiles[0]!), 'utf8');
    expect(sessionText).toContain('Plan: read hello.txt first.');
    expect(sessionText).toContain('File contains secret-token-42.');
    expect(sessionText).toContain('"reasoning":18');
    expect(sessionText).toContain('"reasoning":12');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 30_000);

it('serializes reactivation while a migration is about to prune the same generation', async () => {
  const { env } = await piFixture();
  await configurePi(19878, { env });
  const old = await runtime(dir);
  const receipts = join(old, PI_RECEIPTS_MODULE_FILE);
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const contention = Promise.withResolvers<void>();
  staging.beforeRemove = async path => {
    if (path === receipts) { paused.resolve(); await release.promise; }
  };
  try {
    staging.newBuild = true;
    const first = migrateManagedPiWorkingContext(19878, env);
    await Promise.race([paused.promise, first.then(() => { throw new Error('missing prune'); })]);
    staging.newBuild = false;
    staging.onContention = contention.resolve;
    const second = migrateManagedPiWorkingContext(19878, env);
    await Promise.race([second, contention.promise]);
    release.resolve();
    await Promise.all([first, second]);
    expect(await runtime(dir)).toBe(old);
    expect(await readFile(receipts, 'utf8')).toMatch(/^\/\/ Managed by Grunt:/);
  } finally {
    release.resolve();
    staging.newBuild = false;
    staging.beforeRemove = staging.onContention = undefined;
  }
});

it.skipIf(!hasPi).each(['versioned', 'legacy'])('keeps the first lazy audit and grammars available across a live Pi migration from %s', async layout => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-live-update-'));
  let port: number;
  const env = { ...process.env, PI_CODING_AGENT_DIR: dir, GRUNT_PI_VERITASERUM: '1' };
  let turns = 0;
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete: async () => {
    if (++turns === 1) {
      staging.newBuild = true;
      await migrateManagedPiWorkingContext(port, env);
      if (layout === 'legacy') {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 365 * 86_400_000);
        try { await migrateManagedPiWorkingContext(port, env); } finally { clock.mockRestore(); }
      }
      return { text: 'First draft' };
    }
    return { text: 'Corrected after audit' };
  } }]);
  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: request => app.fetch(request) });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    port = address.port;
    app = createLocalApp(pool, { cwd: dir, port });
    staging.audit = `// Managed by Grunt: test audit
      import { stat } from 'node:fs/promises';
      let first = true;
      export async function auditPiTurn() {
        await stat(new URL('./grunt-pi-grammars/tree-sitter-html.wasm', import.meta.url));
        const blocked = first;
        first = false;
        return { blocked, revisionMessage: 'Please correct the draft' };
      }`;
    await configurePi(port, { env });
    const old = await runtime(dir);
    if (layout === 'legacy') {
      const extensions = join(dir, 'extensions');
      for (const name of [PI_AUDIT_MODULE_FILE, PI_CONTEXT_MODULE_FILE, PI_RECEIPTS_MODULE_FILE, PI_TOOLS_MODULE_FILE, PI_GRAMMARS_DIR]) {
        await cp(join(old, name), join(extensions, name), { recursive: true });
      }
      await installPiExtension(join(extensions, PI_SESSION_EXTENSION_FILE));
      if (staging.audit) await writeFile(join(extensions, PI_AUDIT_MODULE_FILE), staging.audit, { mode: 0o600 });
      await rm(old, { recursive: true });
    }
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile('pi', ['--offline', '--no-context-files', '--no-prompt-templates', '--no-skills', '--no-tools',
        '--provider', 'grunt', '--model', 'grunt', '-p', 'Write a draft.'], { env, cwd: dir, timeout: 15000 },
      (error, output, stderr) => error ? reject(new Error(error.message + stderr)) : resolve(output));
      child.stdin?.end();
    });
    expect(await runtime(dir)).not.toBe(old);
    expect(stdout).toContain('Corrected after audit');
    expect(turns).toBe(2);
    await migrateManagedPiWorkingContext(port, env);
    await expect(stat(old)).rejects.toMatchObject({ code: 'ENOENT' });
    if (layout === 'legacy') expect(await readFile(join(dir, 'extensions', PI_AUDIT_MODULE_FILE), 'utf8')).toBe(staging.audit);
  } finally {
    staging.newBuild = false;
    staging.audit = '';
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 20000);

it('loads a complete runtime if Pi starts from a previously read script after the installer scans readers', async () => {
  const { env } = await piFixture();
  staging.audit = `// Managed by Grunt: late audit
    export async function auditPiTurn() { return { blocked: true, revisionMessage: 'Correct this' }; }`;
  try {
    await configurePi(19878, { env });
    const old = await runtime(dir);
    const delayed = join(dir, 'extensions', 'delayed.mjs');
    await cp(join(dir, 'extensions', PI_SESSION_EXTENSION_FILE), delayed);
    const handlers = new Map<string, (...args: unknown[]) => Promise<void>>();
    const sendUserMessage = vi.fn();
    staging.beforeRemove = async file => {
      if (file !== join(old, PI_RECEIPTS_MODULE_FILE)) return;
      const extension = await import(pathToFileURL(delayed).href);
      await extension.default({ sendUserMessage, on: (name: string, fn: (...args: unknown[]) => Promise<void>) => handlers.set(name, fn) });
    };
    staging.newBuild = true;
    await migrateManagedPiWorkingContext(19878, env);
    await handlers.get('agent_end')!({ messages: [{ role: 'assistant', stopReason: 'stop', content: 'First draft' }] },
      { cwd: dir, sessionManager: { getSessionId: () => 'late' } });
    expect(sendUserMessage).toHaveBeenCalledWith('Correct this', { deliverAs: 'steer' });
  } finally {
    staging.newBuild = false;
    staging.audit = '';
    staging.beforeRemove = undefined;
  }
});

it('keeps the active generation through a staging failure and prunes only managed assets after activation', async () => {
  const { env } = await piFixture();
  await configurePi(19878, { env });
  const old = await runtime(dir);
  const root = join(dir, 'extensions', 'grunt-pi-runtime');
  const script = join(dir, 'extensions', PI_SESSION_EXTENSION_FILE);
  const original = await readFile(script, 'utf8');
  const previous = await readFile(join(old, PI_TOOLS_MODULE_FILE));
  const legacy = join(dir, 'extensions', PI_AUDIT_MODULE_FILE);
  await writeFile(legacy, '// Managed by Grunt: previous build');
  await writeFile(join(old, 'mine'), 'keep');
  try {
    staging.bootId = 'dec89dce-2feb-4651-8b0c-0f3fb93ad467';
    staging.newBuild = staging.fail = true;
    await expect(migrateManagedPiWorkingContext(19878, env)).rejects.toThrow('interrupted staging');
    expect(await readFile(script, 'utf8')).toBe(original);
    expect(await readFile(join(old, PI_TOOLS_MODULE_FILE))).toEqual(previous);
    expect(await readdir(root)).toHaveLength(1);
    expect(await readFile(legacy, 'utf8')).toContain('previous build');
    staging.fail = false;
    staging.edit = script;
    await expect(migrateManagedPiWorkingContext(19878, env)).rejects.toThrow('changed during setup');
    expect(await readFile(script, 'utf8')).toBe('// user edit');
    expect(await readFile(join(old, PI_TOOLS_MODULE_FILE))).toEqual(previous);
    staging.edit = '';
    await writeFile(script, original);
    await migrateManagedPiWorkingContext(19878, env);
    const active = await runtime(dir);
    expect(active).not.toBe(old);
    expect(await readdir(old)).toEqual(['mine']);
    expect(await readFile(legacy, 'utf8')).toContain('previous build');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000 * 60 * 60 * 24 * 365 * 10);
    try { await migrateManagedPiWorkingContext(19878, env); } finally { clock.mockRestore(); }
    expect(await readFile(legacy, 'utf8')).toContain('previous build');
    staging.bootId = '';
    await migrateManagedPiWorkingContext(19878, env);
    expect(await readFile(legacy, 'utf8')).toContain('previous build');
    staging.bootId = '64365451-dd62-4cc3-9a0f-fb7ab0d4e834';
    await migrateManagedPiWorkingContext(19878, env);
    await expect(stat(legacy)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await configurePi(19878, { env })).toEqual({ changed: false });
    const tools = join(active, PI_TOOLS_MODULE_FILE);
    await rm(tools);
    await symlink(script, tools);
    await expect(configurePi(19878, { env })).rejects.toThrow('symbolic link');
  } finally { staging.bootId = undefined; staging.newBuild = staging.fail = false; staging.edit = ''; }
});

it('Pi managed extension stays under 64 KiB, fails open when grunt-pi-tools.mjs is absent, and installs tools/grammars idempotently', async () => {
  expect(PI_SESSION_EXTENSION_SOURCE.startsWith('// Managed by Grunt:')).toBe(true);
  expect(PI_SESSION_EXTENSION_SOURCE).not.toContain('\r');
  expect(PI_SESSION_EXTENSION_SOURCE).not.toContain('Failed-attempt recovery budget');
  expect(PI_SESSION_EXTENSION_SOURCE).toContain("runtimeBase + '__PI_SESSION_MODULE_FILE__'");
  for (const marker of ['__PI_CONTEXT_MODULE_FILE__', '__PI_RECEIPTS_MODULE_FILE__', '__PI_AUDIT_MODULE_FILE__', '__PI_TOOLS_MODULE_FILE__']) {
    expect(PI_SESSION_BUNDLE).toContain(marker);
  }
  expect(Buffer.byteLength(PI_SESSION_EXTENSION_SOURCE, 'utf8')).toBeLessThanOrEqual(PI_SESSION_EXTENSION_MAX_BYTES);

  // Missing grunt-pi-tools.mjs next to grunt-session.js fails open silently even with registerTool.
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-tools-failopen-'));
  const standalonePath = join(dir, 'grunt-session.mjs');
  await installPiExtension(standalonePath, ['audit', 'context', 'receipts']);
  const mod = await import(`${pathToFileURL(standalonePath).href}?failopen=${Date.now()}`) as {
    default: (pi: Record<string, unknown>) => unknown;
  };
  const registered: string[] = [];
  await expect(Promise.resolve(mod.default({
    on: () => {},
    registerTool: (tool: { name: string }) => { registered.push(tool.name); },
    getActiveTools: () => [],
    setActiveTools: () => {}
  }))).resolves.toBeUndefined();
  expect(registered).toEqual(['look', 'web_search', 'web_fetch']);

  // configurePi installs grunt-pi-tools.mjs and grunt-pi-grammars/ idempotently and refuses unmanaged grunt-pi-tools.mjs.
  const piDir = join(dir, 'pi-agent');
  await mkdir(piDir, { recursive: true, mode: 0o700 });
  expect((await configurePi(19878, { env: { PI_CODING_AGENT_DIR: piDir } })).changed).toBe(true);
  const toolsPath = join(await runtime(piDir), PI_TOOLS_MODULE_FILE);
  const grammarsDir = join(await runtime(piDir), PI_GRAMMARS_DIR);
  expect((await readFile(toolsPath, 'utf8')).startsWith('// Managed by Grunt:')).toBe(true);
  expect((await stat(toolsPath)).mode & 0o777).toBe(0o600);
  expect(await readFile(join(grammarsDir, PI_GRAMMARS_LICENSE_FILE), 'utf8')).toContain('web-tree-sitter');
  expect((await stat(join(grammarsDir, 'tree-sitter-html.wasm'))).size).toBeGreaterThan(10_000);
  expect(await configurePi(19878, { env: { PI_CODING_AGENT_DIR: piDir } })).toEqual({ changed: false });

  await writeFile(join(piDir, 'extensions', PI_TOOLS_MODULE_FILE), '// Unmanaged tools file\nexport function registerGruntPiTools() {}\n', { mode: 0o600 });
  await expect(configurePi(19878, { env: { PI_CODING_AGENT_DIR: piDir } })).rejects.toThrow(`Pi ${PI_TOOLS_MODULE_FILE} is not managed by Grunt`);
});

it.skipIf(!hasPi).each(['managed', 'native'])('Pi uses %s read and edit tools in a live Pi process', async tools => {
  const outlineHashline = tools === 'managed';
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-live-tools-'));
  const sessionDir = join(dir, 'sessions');
  const htmlLines = [
    '<!DOCTYPE html>',
    '<html>',
    '<head>',
    '  <style>',
    '    .banner { color: navy; }',
    '  </style>',
    '</head>',
    '<body>',
    ...Array.from({ length: 300 }, (_, i) => `  <p>Line ${i}</p>`),
    '  <script>',
    '    function computeGreeting(name) {',
    '      return "hello " + name;',
    '    }',
    '  </script>',
    '</body>',
    '</html>',
  ];
  await writeFile(join(dir, 'index.html'), htmlLines.join('\n') + '\n', 'utf8');
  const unicodePath = join(dir, 're\u0301sume\u0301 today.txt');
  await writeFile(unicodePath, 'Unicode filename fallback succeeded.', 'utf8');
  const fnLine = htmlLines.findIndex(l => l.includes('function computeGreeting')) + 1;
  const retLine = fnLine + 1;
  const retHash = hashLine('      return "hello " + name;');

  const requests: ModelRequest[] = [];
  const pool = new Sources([{
    id: 'fixture',
    supportsFunctionTools: true,
    available: async () => true,
    complete: async request => {
      requests.push(request);
      if (requests.length === 1) {
        return {
          text: '',
          finishReason: 'tool_calls',
          calls: [withPiWireArguments(request.tools, { type: 'function', id: 'call_outline', function: { name: 'read', arguments: JSON.stringify({ path: 'index.html' }) } })],
        };
      }
      if (requests.length === 2) {
        return {
          text: '',
          finishReason: 'tool_calls',
          calls: [withPiWireArguments(request.tools, { type: 'function', id: 'call_slice', function: { name: 'read', arguments: JSON.stringify({ path: 'index.html', offset: fnLine, limit: 3 }) } })],
        };
      }
      if (requests.length === 3) {
        return {
          text: '',
          finishReason: 'tool_calls',
          calls: [withPiWireArguments(request.tools, {
            type: 'function',
            id: 'call_edit',
            function: {
              name: 'edit',
              arguments: JSON.stringify({
                path: 'index.html',
                edits: outlineHashline
                  ? [{ op: 'replace', startRef: `${retLine}:${retHash}`, content: '      return "hi " + name;' }]
                  : [{ oldText: '      return "hello " + name;', newText: '      return "hi " + name;' }],
              }),
            },
          })],
        };
      }
      if (requests.length === 4) return {
        text: '', finishReason: 'tool_calls',
        calls: [withPiWireArguments(request.tools, { type: 'function', id: 'call_unicode', function: { name: 'read', arguments: JSON.stringify({ path: 'résumé\u202ftoday.txt' }) } })],
      };
      return { text: 'Updated computeGreeting.' };
    },
  }]);

  let app: ReturnType<typeof createLocalApp>;
  const server = serve({ hostname: '127.0.0.1', port: 0, fetch: (request, env) => app.fetch(request, env) });
  try {
    await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    app = createLocalApp(pool, { cwd: dir, port: address.port });
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, ...(outlineHashline ? {} : { GRUNT_PI_OUTLINE_HASHLINE: '0' }) };
    await configurePi(address.port, { env });
    await mockPiAudit(await runtime(dir), 'return { blocked: false };');

    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir,
        '-p', 'Inspect index.html, update computeGreeting, and read résumé today.txt.',
      ], { env, cwd: dir, timeout: 15_000 }, (error, out, err) => {
        if (error) reject(new Error(`${error.message}\n${out}\n${err}`));
        else resolve({ stdout: out, stderr: err });
      });
      child.stdin?.end();
    });

    expect(stdout, stderr).toContain('Updated computeGreeting.');
    expect(requests).toHaveLength(5);
    const toolText = (reqIdx: number, callId: string) =>
      requests[reqIdx]!.messages.find(m => m.role === 'tool' && m.tool_call_id === callId)?.content;
    if (outlineHashline) {
      expect(toolText(1, 'call_outline')).toContain(`function computeGreeting(name) [L${fnLine}-L${fnLine + 2}]`);
      expect(toolText(2, 'call_slice')).toContain(`${retLine}:${retHash}|      return "hello " + name;`);
      expect(toolText(3, 'call_edit')).toContain('Applied 1 hashline edit(s)');
    } else {
      expect(toolText(1, 'call_outline')).toContain('<!DOCTYPE html>');
      expect(toolText(2, 'call_slice')).toContain('return "hello " + name;');
      expect(toolText(3, 'call_edit')).not.toContain('hashline');
      expect(JSON.stringify(requests[0]!.tools)).not.toContain('startRef');
    }
    expect(await readFile(join(dir, 'index.html'), 'utf8')).toContain('return "hi " + name;');
    expect(toolText(4, 'call_unicode')).toContain('Unicode filename fallback succeeded.');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.close();
  }
}, 25_000);

it.skipIf(!hasPi)('Pi restores native read and edit tools, guidelines, and diff details for non-Grunt providers', async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-native-non-grunt-'));
  const sessionDir = join(dir, 'sessions');
  const htmlLines = [
    '<!DOCTYPE html>',
    '<html><body>',
    ...Array.from({ length: 310 }, (_, i) => `<p>Row ${i}</p>`),
    '</body></html>',
  ];
  const rawHtml = htmlLines.join('\n') + '\n';
  await writeFile(join(dir, 'index.html'), rawHtml, 'utf8');

  const capturedBodies: Array<Record<string, unknown>> = [];
  let turn = 0;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    capturedBodies.push(body);
    turn += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = (payload: unknown) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (turn === 1) {
      emit({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c_read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'index.html' }) } }] }, finish_reason: 'tool_calls' }] });
    } else if (turn === 2) {
      emit({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c_edit', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ path: 'index.html', edits: [{ oldText: '<p>Row 5</p>', newText: '<p>Row FIVE</p>' }] }) } }] }, finish_reason: 'tool_calls' }] });
    } else {
      emit({ choices: [{ index: 0, delta: { content: 'Native tools finished.' }, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  try {
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir };
    await configurePi(19878, { env });
    const modelsPath = join(dir, 'models.json');
    const savedModels = JSON.parse(await readFile(modelsPath, 'utf8')) as { providers: Record<string, unknown> };
    savedModels.providers['other'] = {
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      api: 'openai-completions',
      apiKey: 'synthetic-other-key',
      models: [{ id: 'other-model', name: 'other-model', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }],
    };
    await writeFile(modelsPath, JSON.stringify(savedModels, null, 2), { mode: 0o600 });

    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = execFile('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'other', '--model', 'other-model', '--session-dir', sessionDir,
        '-p', 'Read and edit index.html.',
      ], { env, cwd: dir, timeout: 15_000 }, (error, out, err) => {
        if (error) reject(new Error(`${error.message}\n${out}\n${err}`));
        else resolve({ stdout: out, stderr: err });
      });
      child.stdin?.end();
    });

    expect(stdout, stderr).toContain('Native tools finished.');
    expect(capturedBodies).toHaveLength(3);
    const firstMessages = JSON.stringify(capturedBodies[0]!.messages);
    const firstTools = JSON.stringify(capturedBodies[0]!.tools);
    expect(firstMessages).not.toContain('grunt_state');
    expect(firstMessages).not.toMatch(/hashline|LINE:HASH|startRef/);
    expect(firstTools).not.toContain('web_search');
    expect(firstTools).not.toContain('web_fetch');
    expect(firstTools).not.toContain('startRef');
    const toolDefinitions = capturedBodies[0]!.tools as Array<{ function?: { name?: string; parameters?: { properties?: Record<string, unknown> } } }>;
    const nativeReadSchema = toolDefinitions.find(tool => tool.function?.name === 'read')?.function?.parameters?.properties;
    const nativeEditSchema = toolDefinitions.find(tool => tool.function?.name === 'edit')?.function?.parameters?.properties as
      { edits?: { items?: { properties?: Record<string, unknown> } } } | undefined;
    expect(nativeReadSchema).toHaveProperty('path');
    expect(nativeEditSchema?.edits?.items?.properties)
      .toEqual(expect.objectContaining({ oldText: expect.any(Object), newText: expect.any(Object) }));

    const secondMsgs = capturedBodies[1]!.messages as Array<{ role: string; tool_call_id?: string; content?: string }>;
    const readToolMsg = secondMsgs.find(m => m.role === 'tool' && m.tool_call_id === 'c_read')?.content;
    expect(readToolMsg).toBe(rawHtml);

    const sessionFile = (await readdir(sessionDir)).find(f => f.endsWith('.jsonl'));
    const sessionEntries = (await readFile(join(sessionDir, sessionFile!), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as { message?: { role?: string; toolCallId?: string; details?: { diff?: string; patch?: string } } });
    const editResult = sessionEntries.find(e => e.message?.role === 'toolResult' && e.message.toolCallId === 'c_edit')?.message;
    expect(editResult?.details?.diff).toContain('<p>Row 5</p>');
    expect(editResult?.details?.diff).toContain('<p>Row FIVE</p>');
    expect(editResult?.details?.patch).toContain('@@');

    expect(await readFile(join(dir, 'index.html'), 'utf8')).toContain('<p>Row FIVE</p>');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 25_000);

function createMockPiEventStream() {
  const queue: Array<Record<string, unknown>> = [];
  const waiting: Array<(result: IteratorResult<Record<string, unknown>>) => void> = [];
  let done = false;
  let resolveResult!: (value: Record<string, unknown>) => void;
  const finalResult = new Promise<Record<string, unknown>>(resolve => { resolveResult = resolve; });
  return {
    push(event: Record<string, unknown>) {
      if (done) return;
      if (event.type === 'done' || event.type === 'error') {
        done = true;
        resolveResult((event.type === 'done' ? event.message : event.error) as Record<string, unknown>);
      }
      const next = waiting.shift();
      if (next) next({ value: event, done: false });
      else queue.push(event);
    },
    end(result?: Record<string, unknown>) {
      done = true;
      if (result !== undefined) resolveResult(result);
      while (waiting.length) waiting.shift()!({ value: undefined, done: true });
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (queue.length) yield queue.shift()!;
        else if (done) return;
        else {
          const item = await new Promise<IteratorResult<Record<string, unknown>>>(resolve => waiting.push(resolve));
          if (item.done) return;
          yield item.value;
        }
      }
    },
    result: () => finalResult
  };
}

async function setupWrappedPiSession(options: {
  innerStreamSimple: (...args: unknown[]) => ReturnType<typeof createMockPiEventStream>;
  withRegisterProvider?: boolean;
  withPiAi?: boolean;
}) {
  dir = await mkdtemp(join(tmpdir(), 'grunt-pi-stream-wrap-'));
  const extPath = join(dir, 'grunt-session.mjs');
  await installPiExtension(extPath);
  const mod = await import(`${pathToFileURL(extPath).href}?wrap=${Math.random()}`) as {
    default: (pi: Record<string, unknown>, nativePi?: unknown, piAi?: unknown) => Promise<void>;
  };
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
  const sendUserMessage = vi.fn();
  const registeredProviders = new Map<string, Record<string, unknown>>();
  const registerProvider = vi.fn((name: string, config: Record<string, unknown>) => {
    registeredProviders.set(name, config);
  });
  const pi: Record<string, unknown> = {
    sendUserMessage,
    on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
    ...(options.withRegisterProvider === false ? {} : { registerProvider })
  };
  const piAi = options.withPiAi === false ? undefined : {
    createAssistantMessageEventStream: createMockPiEventStream,
    getApiProvider: (api: string) => api === 'openai-completions' ? { streamSimple: options.innerStreamSimple } : undefined
  };
  await mod.default(pi, undefined, piAi);
  return { handlers, sendUserMessage, registerProvider, registeredProviders };
}

it.each([
  {
    name: '504 recovery_timeout with duration',
    errorMessage: '504: {"error":{"type":"server_error","code":"timeout","message":"Failed-attempt recovery budget (45s) exhausted after 2 routes","retry":{"retryable":true,"reason":"recovery_timeout","request_refused_routes":["kilo"],"request_bytes":4096}}}',
    expectedWarning: 'Route timed out after 45s; failing over to next Grunt route...'
  },
  {
    name: '429 task_busy',
    errorMessage: '429: {"error":{"type":"server_error","code":"task_busy","retry":{"retryable":true,"reason":"task_busy","retry_after_ms":1000}}}',
    expectedWarning: 'Waiting for the previous request in this task to finish...'
  },
  {
    name: '429 pool_exhausted',
    errorMessage: '429: {"error":{"type":"pool_exhausted","code":"globally_exhausted","message":"All routes busy","retry":{"retryable":true,"reason":"pool_exhausted"}}}',
    expectedWarning: 'Grunt routes busy; waiting for next available route...'
  },
  {
    name: '409 explicitly retryable overload',
    errorMessage: '409: {"error":{"message":"transient conflict","retry":{"retryable":true,"reason":"overloaded"}}}',
    expectedWarning: 'Grunt route unavailable; failing over to next available route...'
  },
  {
    name: '503 generic retryable error',
    errorMessage: '503: {"error":{"message":"temporary upstream issue","retry":{"retryable":true,"reason":"overloaded"}}}',
    expectedWarning: 'Grunt route unavailable; failing over to next available route...'
  }
])('Pi streamSimple wrapper handles retryable $name with amber warning and no red error', async ({ errorMessage, expectedWarning }) => {
  vi.useFakeTimers({ now: 2_000_000 });
  let attempt = 0;
  const innerStreamSimple = vi.fn(() => {
    attempt += 1;
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      if (attempt === 1) {
        stream.push({ type: 'start', partial: { role: 'assistant', provider: 'grunt', content: [] } });
        stream.push({
          type: 'error',
          reason: 'error',
          error: { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage, content: [] }
        });
        stream.end();
        return;
      }
      const message = { role: 'assistant', provider: 'grunt', stopReason: 'stop', content: [{ type: 'text', text: 'Recovered answer.' }] };
      stream.push({ type: 'start', partial: { ...message, content: [] } });
      stream.push({ type: 'text_start', contentIndex: 0, partial: { ...message, content: [{ type: 'text', text: '' }] } });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Recovered answer.', partial: message });
      stream.push({ type: 'text_end', contentIndex: 0, content: 'Recovered answer.', partial: message });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
    });
    return stream;
  });

  const { handlers, sendUserMessage, registeredProviders } = await setupWrappedPiSession({ innerStreamSimple });
  const notify = vi.fn();
  const setWorkingMessage = vi.fn();
  const model = { provider: 'grunt', id: 'grunt', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8788/v1' };
  const ctx = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    sessionManager: { getSessionId: () => 'pi-warn-session' },
    ui: { notify, setWorkingMessage }
  };
  await handlers.get('session_start')!({ reason: 'startup' }, ctx);
  const wrapped = registeredProviders.get('grunt')?.streamSimple as (m: unknown, c: unknown, o: unknown) => ReturnType<typeof createMockPiEventStream>;
  expect(typeof wrapped).toBe('function');

  const fetcher = vi.fn(async () => Response.json({ ready: true }));
  vi.stubGlobal('fetch', fetcher);

  const out = wrapped(model, { messages: [{ role: 'user', content: 'Hello' }] }, { signal: new AbortController().signal });
  const events: Array<Record<string, unknown>> = [];
  const collect = (async () => {
    for await (const event of out) events.push(event);
  })();

  await vi.advanceTimersByTimeAsync(4999);
  expect(innerStreamSimple).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledExactlyOnceWith(expectedWarning, 'warning');
  expect(expectedWarning).not.toContain('{');
  expect(setWorkingMessage).toHaveBeenCalledWith('Waiting for next Grunt route...');

  await vi.advanceTimersByTimeAsync(1);
  await collect;

  expect(innerStreamSimple).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenCalledWith('http://127.0.0.1:8788/v1/retry-status', expect.any(Object));
  expect(events.map(e => e.type)).toEqual(['start', 'text_start', 'text_delta', 'text_end', 'done']);
  expect(events.some(e => e.type === 'error')).toBe(false);
  expect(setWorkingMessage).toHaveBeenLastCalledWith(undefined);
  expect(sendUserMessage).not.toHaveBeenCalled();
});

it.each([
  '400: {"error":{"type":"invalid_request_error","message":"Bad request"}}',
  '400: {"error":{"message":"Bad request","retry":{"retryable":true,"reason":"recovery_timeout"}}}',
  '401: {"error":{"message":"Unauthorized","retry":{"retryable":true}}}',
  '403: {"error":{"type":"auth_error","message":"Forbidden"}}',
  '403: {"error":{"message":"Forbidden","retry":{"retryable":true,"reason":"quota"}}}',
  '500: {"error":{"type":"configuration_error","message":"Bad config","retry":{"retryable":true}}}',
  '500: {"error":{"type":"authentication_error","message":"Invalid key","retry":{"retryable":true}}}',
  '504: {"type":"pool_exhausted","retry":{"retryable":false}}',
  'Connection error: connect ECONNREFUSED 127.0.0.1:8788'
])('Pi streamSimple wrapper passes non-retryable stopping error through without warning: %s', async errorMessage => {
  const innerStreamSimple = vi.fn(() => {
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      stream.push({
        type: 'error',
        reason: 'error',
        error: { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage, content: [] }
      });
      stream.end();
    });
    return stream;
  });

  const { handlers, sendUserMessage, registeredProviders } = await setupWrappedPiSession({ innerStreamSimple });
  const notify = vi.fn();
  const setWorkingMessage = vi.fn();
  const model = { provider: 'grunt', id: 'grunt', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8788/v1' };
  const ctx = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    ui: { notify, setWorkingMessage }
  };
  await handlers.get('session_start')!({ reason: 'startup' }, ctx);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);

  const wrapped = registeredProviders.get('grunt')!.streamSimple as (m: unknown, c: unknown, o: unknown) => ReturnType<typeof createMockPiEventStream>;
  const out = wrapped(model, { messages: [{ role: 'user', content: 'Hello' }] }, { signal: new AbortController().signal });
  const events: Array<Record<string, unknown>> = [];
  for await (const event of out) events.push(event);

  expect(innerStreamSimple).toHaveBeenCalledTimes(1);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: 'error', reason: 'error', error: { stopReason: 'error', errorMessage } });
  expect(notify).not.toHaveBeenCalled();
  expect(setWorkingMessage).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  expect(sendUserMessage).not.toHaveBeenCalled();
});

it('Pi streamSimple wrapper forwards mid-stream failure after partial output without silent replay or double-retry', async () => {
  const errorMessage = '504: {"error":{"message":"Failed-attempt recovery budget (45s) exhausted","retry":{"retryable":true,"reason":"recovery_timeout"}}}';
  const errorMsg = { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage, content: [{ type: 'text', text: 'Partial ' }], timestamp: 42 };
  const innerStreamSimple = vi.fn(() => {
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: { role: 'assistant', provider: 'grunt', content: [] } });
      stream.push({ type: 'text_start', contentIndex: 0, partial: { role: 'assistant', provider: 'grunt', content: [{ type: 'text', text: '' }] } });
      stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Partial ', partial: { role: 'assistant', provider: 'grunt', content: [{ type: 'text', text: 'Partial ' }] } });
      stream.push({ type: 'error', reason: 'error', error: errorMsg });
      stream.end();
    });
    return stream;
  });

  const { handlers, sendUserMessage, registeredProviders } = await setupWrappedPiSession({ innerStreamSimple });
  const notify = vi.fn();
  const setWorkingMessage = vi.fn();
  const model = { provider: 'grunt', id: 'grunt', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8788/v1' };
  const abort = vi.fn();
  const ctx = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    signal: new AbortController().signal,
    abort,
    hasPendingMessages: () => false,
    ui: { notify, setWorkingMessage }
  };
  await handlers.get('session_start')!({ reason: 'startup' }, ctx);
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);

  const wrapped = registeredProviders.get('grunt')!.streamSimple as (m: unknown, c: unknown, o: unknown) => ReturnType<typeof createMockPiEventStream>;
  const out = wrapped(model, { messages: [{ role: 'user', content: 'Stream' }] }, { signal: new AbortController().signal });
  const events: Array<Record<string, unknown>> = [];
  for await (const event of out) events.push(event);

  expect(innerStreamSimple).toHaveBeenCalledTimes(1);
  expect(events.map(e => e.type)).toEqual(['start', 'text_start', 'text_delta', 'error']);
  expect(notify).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();

  // The wrapper handles partial output before Pi evaluates native retry.
  await handlers.get('agent_end')!({ messages: [{ ...errorMsg }] }, ctx);
  expect(fetcher).not.toHaveBeenCalled();
  expect(sendUserMessage).not.toHaveBeenCalled();
  expect(abort).not.toHaveBeenCalled();
});

it('Pi streamSimple wrapper confirms stripped 504 disposition via /v1/retry-status before warning', async () => {
  vi.useFakeTimers({ now: 3_500_000 });
  const model = { provider: 'grunt', id: 'grunt', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8788/v1' };

  // 1) Stripped 504 confirmed non-retryable -> NO amber warning, NO working message, red error forwarded.
  const nonRetryableInner = vi.fn(() => {
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      stream.push({
        type: 'error',
        reason: 'error',
        error: { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage: '504 Gateway Timeout', content: [], timestamp: 91 }
      });
      stream.end();
    });
    return stream;
  });
  const s1 = await setupWrappedPiSession({ innerStreamSimple: nonRetryableInner });
  const notify1 = vi.fn();
  const setWorking1 = vi.fn();
  const ctx1 = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    sessionManager: { getSessionId: () => 'flat-504-nonretryable' },
    signal: new AbortController().signal,
    hasPendingMessages: () => false,
    ui: { notify: notify1, setWorkingMessage: setWorking1 }
  };
  await s1.handlers.get('session_start')!({ reason: 'startup' }, ctx1);
  const fetch1 = vi.fn(async () => Response.json({ ready: true, lastFailure: { retryable: false, reason: 'timeout' } }));
  vi.stubGlobal('fetch', fetch1);

  const wrapped1 = s1.registeredProviders.get('grunt')!.streamSimple as (m: unknown, c: unknown, o: unknown) => ReturnType<typeof createMockPiEventStream>;
  const events1: Array<Record<string, unknown>> = [];
  for await (const event of wrapped1(model, { messages: [{ role: 'user', content: 'hi' }] }, { signal: new AbortController().signal })) {
    events1.push(event);
  }
  expect(fetch1).toHaveBeenCalledTimes(1);
  expect(nonRetryableInner).toHaveBeenCalledTimes(1);
  expect(notify1).not.toHaveBeenCalled();
  expect(setWorking1).not.toHaveBeenCalled();
  expect(events1).toHaveLength(1);
  expect(events1[0]).toMatchObject({ type: 'error', reason: 'error', error: { errorMessage: '504 Gateway Timeout' } });

  // 2) Stripped 504 confirmed retryable -> warns ONLY after /v1/retry-status confirms, then retries cleanly.
  let attempt = 0;
  const retryableInner = vi.fn(() => {
    attempt += 1;
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      if (attempt === 1) {
        stream.push({
          type: 'error',
          reason: 'error',
          error: { role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage: '504 Gateway Timeout', content: [] }
        });
      } else {
        const message = { role: 'assistant', provider: 'grunt', stopReason: 'stop', content: [{ type: 'text', text: 'Recovered.' }] };
        stream.push({ type: 'start', partial: { ...message, content: [] } });
        stream.push({ type: 'text_delta', contentIndex: 0, delta: 'Recovered.', partial: message });
        stream.push({ type: 'done', reason: 'stop', message });
      }
      stream.end();
    });
    return stream;
  });
  const s2 = await setupWrappedPiSession({ innerStreamSimple: retryableInner });
  const notify2 = vi.fn();
  const setWorking2 = vi.fn();
  const ctx2 = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    sessionManager: { getSessionId: () => 'flat-504-retryable' },
    ui: { notify: notify2, setWorkingMessage: setWorking2 }
  };
  await s2.handlers.get('session_start')!({ reason: 'startup' }, ctx2);
  const firstPoll = Promise.withResolvers<Response>();
  const fetch2 = vi.fn()
    .mockReturnValueOnce(firstPoll.promise)
    .mockImplementation(async () => Response.json({ ready: true }));
  vi.stubGlobal('fetch', fetch2);

  const wrapped2 = s2.registeredProviders.get('grunt')!.streamSimple as (m: unknown, c: unknown, o: unknown) => ReturnType<typeof createMockPiEventStream>;
  const events2: Array<Record<string, unknown>> = [];
  const collect2 = (async () => {
    for await (const event of wrapped2(model, { messages: [{ role: 'user', content: 'hi' }] }, { signal: new AbortController().signal })) {
      events2.push(event);
    }
  })();

  await vi.advanceTimersByTimeAsync(10);
  // Still awaiting /v1/retry-status confirmation: no warning yet.
  expect(fetch2).toHaveBeenCalledTimes(1);
  expect(notify2).not.toHaveBeenCalled();

  firstPoll.resolve(Response.json({ ready: true, lastFailure: { retryable: true, reason: 'recovery_timeout' } }));
  await vi.advanceTimersByTimeAsync(10);
  expect(notify2).toHaveBeenCalledExactlyOnceWith('Grunt route timed out; failing over to next available route...', 'warning');
  expect(setWorking2).toHaveBeenCalledWith('Waiting for next Grunt route...');

  await vi.advanceTimersByTimeAsync(5000);
  await collect2;
  expect(retryableInner).toHaveBeenCalledTimes(2);
  expect(events2.map(e => e.type)).toEqual(['start', 'text_delta', 'done']);
  expect(setWorking2).toHaveBeenLastCalledWith(undefined);
});

it('Pi streamSimple wrapper aborts cleanly during failover wait and restores working message', async () => {
  vi.useFakeTimers({ now: 3_000_000 });
  const innerStreamSimple = vi.fn(() => {
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      stream.push({
        type: 'error',
        reason: 'error',
        error: {
          role: 'assistant',
          provider: 'grunt',
          stopReason: 'error',
          errorMessage: '429: {"error":{"type":"pool_exhausted","retry":{"retryable":true,"reason":"pool_exhausted"}}}',
          content: []
        }
      });
      stream.end();
    });
    return stream;
  });

  const { handlers, registeredProviders } = await setupWrappedPiSession({ innerStreamSimple });
  const notify = vi.fn();
  const setWorkingMessage = vi.fn();
  const model = { provider: 'grunt', id: 'grunt', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8788/v1' };
  const ctx = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    ui: { notify, setWorkingMessage }
  };
  await handlers.get('session_start')!({ reason: 'startup' }, ctx);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ready: false, retryAt: Date.now() + 60_000 })));

  const controller = new AbortController();
  const wrapped = registeredProviders.get('grunt')!.streamSimple as (m: unknown, c: unknown, o: unknown) => ReturnType<typeof createMockPiEventStream>;
  const out = wrapped(model, { messages: [{ role: 'user', content: 'Wait then cancel' }] }, { signal: controller.signal });
  const events: Array<Record<string, unknown>> = [];
  const collect = (async () => {
    for await (const event of out) events.push(event);
  })();

  await vi.advanceTimersByTimeAsync(100);
  expect(notify).toHaveBeenCalledExactlyOnceWith('Grunt routes busy; waiting for next available route...', 'warning');
  expect(setWorkingMessage).toHaveBeenCalledWith('Waiting for next Grunt route...');

  controller.abort();
  await collect;

  expect(innerStreamSimple).toHaveBeenCalledTimes(1);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ type: 'error', reason: 'aborted', error: { stopReason: 'aborted' } });
  expect(setWorkingMessage).toHaveBeenLastCalledWith(undefined);
});

it('Pi extension skips registerProvider when grunt is absent from modelRegistry and registers idempotently once present', async () => {
  const innerStreamSimple = vi.fn(() => createMockPiEventStream());
  const { handlers, registerProvider } = await setupWrappedPiSession({ innerStreamSimple });

  const withoutGrunt = {
    cwd: dir,
    model: { provider: 'anthropic', id: 'claude' },
    modelRegistry: { getProvider: () => undefined }
  };
  await handlers.get('session_start')!({ reason: 'startup' }, withoutGrunt);
  await handlers.get('model_select')!({ model: withoutGrunt.model }, withoutGrunt);
  expect(registerProvider).not.toHaveBeenCalled();

  const withGrunt = {
    cwd: dir,
    model: { provider: 'grunt', id: 'grunt', baseUrl: 'http://127.0.0.1:8788/v1' },
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined }
  };
  await handlers.get('model_select')!({ model: withGrunt.model }, withGrunt);
  await handlers.get('model_select')!({ model: withGrunt.model }, withGrunt);
  await handlers.get('session_start')!({ reason: 'startup' }, withGrunt);
  expect(registerProvider).toHaveBeenCalledTimes(1);
  expect(registerProvider).toHaveBeenCalledWith('grunt', expect.objectContaining({ api: 'openai-completions', streamSimple: expect.any(Function) }));

  // Reload re-registers the provider cleanly.
  await handlers.get('session_start')!({ reason: 'reload' }, withGrunt);
  expect(registerProvider).toHaveBeenCalledTimes(2);
});

it('Pi skips registerProvider when GRUNT_PI_RESUME_STEER=0 and blocks partial-output replay in agent_end fallback', async () => {
  vi.useFakeTimers({ now: 4_000_000 });
  const errorMessage = '504: {"error":{"message":"Failed-attempt recovery budget (45s) exhausted","retry":{"retryable":true,"reason":"recovery_timeout"}}}';

  // 1) GRUNT_PI_RESUME_STEER=0 skips registerProvider completely so an existing custom streamer stays untouched.
  vi.stubEnv('GRUNT_PI_RESUME_STEER', '0');
  const existingStreamer = vi.fn(() => {
    const stream = createMockPiEventStream();
    queueMicrotask(() => {
      const message = { role: 'assistant', provider: 'grunt', stopReason: 'stop', content: [{ type: 'text', text: 'Custom streamer handled it.' }] };
      stream.push({ type: 'start', partial: { ...message, content: [] } });
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end();
    });
    return stream;
  });
  const innerStreamSimple = vi.fn(() => createMockPiEventStream());
  const disabled = await setupWrappedPiSession({ innerStreamSimple });
  disabled.registeredProviders.set('grunt', { api: 'openai-completions', streamSimple: existingStreamer });
  const model = { provider: 'grunt', id: 'grunt', api: 'openai-completions', baseUrl: 'http://127.0.0.1:8788/v1' };
  const disabledAbort = vi.fn();
  const ctx = {
    cwd: dir,
    model,
    modelRegistry: { getProvider: (name: string) => name === 'grunt' ? { id: 'grunt' } : undefined },
    abort: disabledAbort,
    ui: { notify: vi.fn(), setWorkingMessage: vi.fn() }
  };
  await disabled.handlers.get('session_start')!({ reason: 'startup' }, ctx);
  await disabled.handlers.get('model_select')!({ model }, ctx);
  await disabled.handlers.get('before_agent_start')!({ systemPrompt: '' }, ctx);
  expect(disabled.registerProvider).not.toHaveBeenCalled();
  // With recovery disabled, agent_end also leaves Pi's native retry untouched (does not call ctx.abort).
  await disabled.handlers.get('agent_end')!({
    messages: [{ role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage, content: [{ type: 'text', text: 'Partial output' }] }]
  }, ctx);
  expect(disabledAbort).not.toHaveBeenCalled();
  const activeStreamer = disabled.registeredProviders.get('grunt')!.streamSimple as typeof existingStreamer;
  expect(activeStreamer).toBe(existingStreamer);
  const events: Array<Record<string, unknown>> = [];
  for await (const event of activeStreamer()) events.push(event);
  expect(existingStreamer).toHaveBeenCalledTimes(1);
  expect(innerStreamSimple).not.toHaveBeenCalled();
  expect(events.at(-1)).toMatchObject({ type: 'done', message: { content: [{ type: 'text', text: 'Custom streamer handled it.' }] } });

  // 2) Older Pi without registerProvider falls back to agent_end recovery only when no output streamed.
  vi.stubEnv('GRUNT_PI_RESUME_STEER', '1');
  const fallback = await setupWrappedPiSession({ innerStreamSimple, withRegisterProvider: false });
  const fetcher = vi.fn(async () => Response.json({ ready: true }));
  vi.stubGlobal('fetch', fetcher);
  const abort = vi.fn();
  const fallbackCtx = {
    cwd: dir,
    model,
    signal: new AbortController().signal,
    abort,
    hasPendingMessages: () => false
  };
  // The fallback leaves partial output visible without polling or steering.
  await fallback.handlers.get('agent_end')!({
    messages: [{ role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage, content: [{ type: 'text', text: 'Partial output' }] }]
  }, fallbackCtx);
  expect(fetcher).not.toHaveBeenCalled();
  expect(fallback.sendUserMessage).not.toHaveBeenCalled();
  expect(abort).not.toHaveBeenCalled();

  // Pre-output error -> agent_end fallback recovers normally.
  const pending = fallback.handlers.get('agent_end')!({
    messages: [{ role: 'assistant', provider: 'grunt', stopReason: 'error', errorMessage, content: [] }]
  }, fallbackCtx);
  await vi.advanceTimersByTimeAsync(5000);
  await pending;
  expect(fallback.sendUserMessage).toHaveBeenCalledExactlyOnceWith('Providers are back. Continue where you left off.', { deliverAs: 'steer' });
});

it.skipIf(!hasPi).each([
  { resumeEnv: '1', expectedRequests: 1 },
  { resumeEnv: '0', expectedRequests: 3 }
])('Pi native auto-retry after mid-stream partial output respects GRUNT_PI_RESUME_STEER=$resumeEnv', async ({ resumeEnv, expectedRequests }) => {
  dir = await mkdtemp(join(tmpdir(), `grunt-pi-partial-retry-${resumeEnv}-`));
  const sessionDir = join(dir, 'sessions');
  let requests = 0;
  let recoveryPolls = 0;
  const server = createServer((req, res) => {
    if (req.url === '/v1/retry-status') {
      recoveryPolls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true }));
      return;
    }
    requests += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Partial output before drop' }, finish_reason: null }] })}\n\n`);
    // End stream abruptly without finish_reason so Pi classifies it as a retryable stream drop.
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected loopback port');
  try {
    const env = { ...process.env, PI_CODING_AGENT_DIR: dir, GRUNT_PI_RESUME_STEER: resumeEnv };
    await configurePi(address.port, { env });
    // Explicitly enable Pi native auto-retry to verify both settings.
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 50 } }));
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('pi', [
        '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills',
        '--provider', 'grunt', '--model', 'grunt', '--session-dir', sessionDir,
        '-p', 'Stream something'
      ], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      const timer = setTimeout(() => { child.kill(); reject(new Error(`pi timed out: ${stderr}`)); }, 15_000);
      child.on('error', error => { clearTimeout(timer); reject(error); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    expect(requests).toBe(expectedRequests);
    expect(recoveryPolls).toBe(0);
    const sessionFiles = await readdir(sessionDir);
    const sessionLog = await readFile(join(sessionDir, sessionFiles.find(file => file.endsWith('.jsonl'))!), 'utf8');
    expect(sessionLog).toContain('Partial output before drop');
    expect(sessionLog).toContain('"stopReason":"error"');
    expect(sessionLog).not.toContain('Providers are back.');
    expect(result.code).not.toBeNull();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}, 20_000);
