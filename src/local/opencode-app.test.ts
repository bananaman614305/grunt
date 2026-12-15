import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry, DECLARATIVE_APP_INSTALL, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { DeclarativeAppAdapter } from '../registry.js';
import { openAcpClient } from './acp-client.js';
import { createLocalApp } from './api.js';
import * as sandbox from './app-sandbox.js';
import { withVerifiedCredentialCapture } from './attempt-context.js';
import { declarativeAppDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApp, setupDeclarativeApp } from './declarative-app.js';
import { DiagnosticsStore } from './diagnostics.js';
import { executable } from './multiplexer.js';
import { acpDiagnosticError, loadOpenCodeRuntimePlugin, openCodeAcpStderr, openCodeApp, opencodeNativeAuthPath, parseAcpUsage, parseAcpUsageEvent, readOpenCodeEffectiveVersion, readOpenCodeLogin, stageOpenCodeConversation } from './opencode-app.js';
import { openCodeApiKeyVersion } from './opencode-catalog.js';
import createOpenCodeRuntimePlugin, {
  OPENCODE_CONVERSATION_FILE,
  OPENCODE_RUNTIME_READY_FILE,
  expandOpenCodeConversation,
  extractEventTokens,
  extractWireUsage,
  formatAcpUsageLine,
  reportUsage
} from './opencode-runtime-plugin.js';
import { createJsonUsageScanner, isStreamOptionsRejection } from './wire-inspection.js';
import { Sources } from './source.js';

const detectedBackend = await sandbox.detectSandboxBackend();
// Real OpenCode sandbox tests need Linux bwrap; elsewhere they report as skipped.
const realBwrap = detectedBackend?.kind === 'bwrap' ? detectedBackend : undefined;
const tempDirs: string[] = [];
async function makeTemp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

it('migrates the OpenCode installer to an ACP app while preserving its pool and policy', () => {
  const legacy = bundledRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const migrated = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === legacy.id);
  expect(migrated).not.toHaveProperty('weight');
  expect(migrated).toMatchObject({
    id: legacy.id, install: 'declarative:app',
    declarativeApp: { transport: { type: 'acp' }, mcpToolProxy: 'acp-http', policyVersion: '2026-11-15' },
  });
  expect(migrated?.model).toBeUndefined();
  expect(legacy.install).toBe('npm:opencode-ai');
});

it('keeps a formerly free configured model unavailable when its live price changes', async () => {
  const installed = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === 'opencode');
  if (!isDeclarativeAppAdapter(installed)) throw new Error('Missing OpenCode app migration');
  vi.spyOn(sandbox, 'readAppState').mockResolvedValue({
    version: 1, binaryRelPath: 'opencode', installedAt: '2026-12-06T00:00:00Z',
    installerFingerprint: sandbox.installerFingerprint(installed.declarativeApp.installer),
  });
  vi.spyOn(sandbox, 'resolveInstalledBinary').mockResolvedValue('/app/pkg/opencode');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    opencode: { models: {
      'big-pickle': { id: 'big-pickle', cost: { input: 1, output: 1 }, limit: { context: 200000 } },
      'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', cost: { input: 0, output: 0 }, limit: { context: 200000 } },
    } },
  })));
  const source = openCodeApp('/tmp', () => ['big-pickle']);
  try {
    await expect(source.available()).resolves.toBe(false);
    await expect(source.complete({
      model: 'opencode', cwd: '/tmp', messages: [{ role: 'user', content: 'Say OK' }], tools: [], stream: false,
    }, AbortSignal.timeout(2000))).rejects.toThrow(/no allowlisted free models/);
  } finally {
    await source.close();
  }
});

it('validates GRUNT_ACP_USAGE lines strictly and ignores malformed values', () => {
  expect(parseAcpUsage('GRUNT_ACP_USAGE {"inputTokens":210,"outputTokens":45,"cachedInputTokens":100,"reasoningTokens":12}'))
    .toEqual({ inputTokens: 210, outputTokens: 45, cachedInputTokens: 100, reasoningTokens: 12 });
  expect(parseAcpUsage('GRUNT_ACP_USAGE {"prompt_tokens":50,"completion_tokens":10}'))
    .toEqual({ inputTokens: 50, outputTokens: 10 });
  expect(parseAcpUsage('GRUNT_ACP_USAGE not-json')).toBeUndefined();
  expect(parseAcpUsage('GRUNT_ACP_USAGE {"inputTokens":-1,"outputTokens":5}')).toBeUndefined();
  expect(parseAcpUsage('GRUNT_ACP_USAGE {"inputTokens":1.5,"outputTokens":5}')).toBeUndefined();
  expect(parseAcpUsage('GRUNT_ACP_USAGE ' + 'x'.repeat(4096))).toBeUndefined();
  expect(parseAcpUsageEvent('GRUNT_ACP_USAGE {"id":"bad","inputTokens":10,"outputTokens":2}')).toBeUndefined();
  expect(parseAcpUsageEvent('GRUNT_ACP_USAGE {"id":0,"inputTokens":10,"outputTokens":2}')).toBeUndefined();
  expect(parseAcpUsageEvent('GRUNT_ACP_USAGE {"id":-3,"inputTokens":10,"outputTokens":2}')).toBeUndefined();
  expect(parseAcpUsageEvent('GRUNT_ACP_USAGE {"id":1.5,"inputTokens":10,"outputTokens":2}')).toBeUndefined();
  expect(parseAcpUsageEvent('GRUNT_ACP_USAGE {"id":2,"inputTokens":10,"outputTokens":2}')).toEqual({
    type: 'usage', id: 2, usage: { inputTokens: 10, outputTokens: 2 }
  });
});

it('emits GRUNT_ACP_USAGE from openCodeRuntimePlugin across SSE, JSON, Responses, Anthropic, and step-finish fallback without double-emitting', async () => {
  const dir = await makeTemp('grunt-opencode-plugin-');
  const pluginPath = join(dir, 'grunt-opencode-runtime.mjs');
  const driverPath = join(dir, 'driver.mjs');
  await writeFile(pluginPath, await loadOpenCodeRuntimePlugin(), { mode: 0o600 });
  await writeFile(driverPath, `
import pluginFactory from ${JSON.stringify(pluginPath)};
const encoder = new TextEncoder();
const sse = parts => new Response(new ReadableStream({
  start(controller) {
    for (const part of parts) controller.enqueue(encoder.encode(part));
    controller.close();
  }
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

let step = 0;
globalThis.fetch = async (url, init) => {
  step++;
  if (step === 1) {
    // OpenAI Chat Completions split-chunk SSE; verify stream_options injected.
    const body = JSON.parse(init.body);
    if (body.stream_options?.include_usage !== true) throw new Error('missing stream_options');
    const full = 'data: {"choices":[{"delta":{"content":"hi"}}]}\\n\\ndata: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":50},"completion_tokens_details":{"reasoning_tokens":7}}}\\n\\ndata: [DONE]\\n\\n';
    return sse([full.slice(0, 75), full.slice(75, 130), full.slice(130)]);
  }
  if (step === 2) {
    // Anthropic Messages SSE (message_start + message_delta + message_stop).
    return sse([
      'event: message_start\\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_read_input_tokens":40,"cache_creation_input_tokens":10,"output_tokens":1}}}\\n\\n',
      'event: message_delta\\ndata: {"type":"message_delta","usage":{"output_tokens":25}}\\n\\n',
      'event: message_stop\\ndata: {"type":"message_stop"}\\n\\n'
    ]);
  }
  if (step === 3) {
    // OpenAI Responses SSE.
    return sse([
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":300,"output_tokens":40,"input_tokens_details":{"cached_tokens":100},"output_tokens_details":{"reasoning_tokens":8}}}}\\n\\n'
    ]);
  }
  if (step === 4) {
    // Non-streaming JSON with no usage -> event(step-finish) fallback must emit once.
    return Response.json({ choices: [{ message: { content: 'fallback' } }] });
  }
  throw new Error('unexpected step ' + step);
};

const plugin = await pluginFactory({ directory: ${JSON.stringify(dir)} });
const cfg = { provider: { opencode: {} } };
plugin.config(cfg);
const f = cfg.provider.opencode.options.fetch;

// 1. Chat SSE + subsequent step-finish event must NOT double-emit.
await (await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) })).text();
plugin.event({ event: { type: 'message.part.updated', properties: { part: { id: 'p1', type: 'step-finish', tokens: { input: 999, output: 999 } } } } });
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 2. Anthropic SSE.
await (await f('https://opencode.ai/zen/v1/messages', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) })).text();
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 3. Responses SSE.
await (await f('https://opencode.ai/zen/v1/responses', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) })).text();
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 4. Missing wire usage -> step-finish fallback emits once and deduplicates repeated part ID.
await (await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: false }) })).json();
await new Promise(resolve => setTimeout(resolve, 25));
plugin.event({ event: { type: 'message.part.updated', properties: { part: { id: 'p4', type: 'step-finish', tokens: { input: 70, output: 15, reasoning: 5, cache: { read: 30, write: 0 } } } } } });
plugin.event({ event: { type: 'message.part.updated', properties: { part: { id: 'p4', type: 'step-finish', tokens: { input: 70, output: 15, reasoning: 5, cache: { read: 30, write: 0 } } } } } });
`, { mode: 0o600 });

  const run = spawnSync(process.execPath, [driverPath], { encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  const usages = run.stderr.split('\n').map(parseAcpUsage).filter(Boolean);
  expect(usages).toEqual([
    { inputTokens: 200, outputTokens: 30, cachedInputTokens: 50, reasoningTokens: 7 },
    { inputTokens: 130, outputTokens: 25, cachedInputTokens: 40 },
    { inputTokens: 300, outputTokens: 40, cachedInputTokens: 100, reasoningTokens: 8 },
    { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, reasoningTokens: 5 }
  ]);
});

it.skipIf(!realBwrap)('Reproduction meter-gap-1: meters OpenCode ACP tool turns and text turns into DiagnosticsStore without unknownInput', async () => {
  const backend = realBwrap!;

  const configDir = await makeTemp('grunt-opencode-acp-meter-');
  const diagDir = await makeTemp('grunt-opencode-diag-');
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });

  const acpScript = [
    '#!/usr/bin/env node',
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let server;',
    'rl.on("line", async line => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
    '  } else if (msg.method === "session/new") {',
    '    server = msg.params.mcpServers[0];',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_meter_1" } }));',
    '  } else if (msg.method === "session/prompt") {',
    '    const text = msg.params.prompt[0].text;',
    '    // Emit malformed lines to prove they are ignored without failing the turn.',
    '    console.error("GRUNT_ACP_USAGE not-json");',
    '    console.error("GRUNT_ACP_USAGE {\\"inputTokens\\":-5,\\"outputTokens\\":10}");',
    '    let reply = "plain:" + text;',
    '    if (server) {',
    '      console.error("GRUNT_ACP_USAGE " + JSON.stringify({ inputTokens: 310, outputTokens: 42, cachedInputTokens: 110, reasoningTokens: 8 }));',
    '      const response = await fetch(server.url, {',
    '        method: "POST",',
    '        headers: { ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), Accept: "application/json, text/event-stream", "Content-Type": "application/json" },',
    '        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { query: text } } })',
    '      });',
    '      reply = "tool:" + (await response.json()).result.content[0].text;',
    '      console.error("GRUNT_ACP_USAGE " + JSON.stringify({ inputTokens: 520, outputTokens: 28, cachedInputTokens: 200, reasoningTokens: 4 }));',
    '    } else {',
    '      console.error("GRUNT_ACP_USAGE " + JSON.stringify({ inputTokens: 90, outputTokens: 12, cachedInputTokens: 20 }));',
    '    }',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_meter_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } }));',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
    '  }',
    '});'
  ].join('\n') + '\n';

  const srcDir = await makeTemp('grunt-opencode-pack-');
  await writeFile(join(srcDir, 'mock-opencode'), acpScript, { mode: 0o755 });
  const tarPath = join(srcDir, 'mock-opencode.tar.gz');
  execFileSync('tar', ['-czf', tarPath, '-C', srcDir, 'mock-opencode']);
  const archiveBytes = await readFile(tarPath);

  const adapter: DeclarativeAppAdapter = {
    id: 'opencode',
    kind: 'model',
    tier: 'experimental',
    weight: 0.01,
    modalities: ['text'],
    model: 'deepseek-v4.1-flash-free',
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: {
        type: 'archive',
        urls: {
          'linux-x64': 'https://releases.opencode.example/mock-opencode.tar.gz',
          'linux-arm64': 'https://releases.opencode.example/mock-opencode.tar.gz'
        },
        bin: 'mock-opencode'
      },
      auth: { type: 'none' },
      transport: { type: 'acp', args: ['acp'] },
      mcpToolProxy: 'acp-http',
      disclosure: 'Mock OpenCode ACP metering fixture.',
      policyVersion: '2026-11-15',
      policyUrl: 'https://opencode.example/privacy',
      name: 'OpenCode'
    }
  };

  await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await setupDeclarativeApp(adapter, {
    directory: configDir,
    squire: {},
    notify: () => {},
    background: true,
    backend,
    fetcher: async () => new Response(archiveBytes, { status: 200 })
  });

  const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend, acpStderr: openCodeAcpStderr });
  const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }) });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool, { cwd: configDir });
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  try {
    // 1. Tool turn + resumed final text turn.
    const first = await send({ model: 'opencode', messages: [{ role: 'user', content: 'find x' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.usage).toEqual({
      prompt_tokens: 310, completion_tokens: 42, total_tokens: 352,
      prompt_tokens_details: { cached_tokens: 110 }, completion_tokens_details: { reasoning_tokens: 8 }
    });
    const [call] = firstJson.choices[0].message.tool_calls;

    const second = await send({
      model: 'opencode',
      tools,
      messages: [
        { role: 'user', content: 'find x' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'found-x' }
      ]
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.choices[0].message.content).toBe('tool:found-x');
    expect(secondJson.usage).toEqual({
      prompt_tokens: 520, completion_tokens: 28, total_tokens: 548,
      prompt_tokens_details: { cached_tokens: 200 }, completion_tokens_details: { reasoning_tokens: 4 }
    });

    // 2. Plain text turn.
    const plain = await send({ model: 'opencode', messages: [{ role: 'user', content: 'hello' }] });
    expect(plain.status).toBe(200);
    const plainJson = await plain.json();
    expect(plainJson.choices[0].message.content).toBe('plain:hello');
    expect(plainJson.usage).toEqual({
      prompt_tokens: 90, completion_tokens: 12, total_tokens: 102,
      prompt_tokens_details: { cached_tokens: 20 }
    });

    const summary = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/summary')).json();
    expect(summary.providers).toEqual([expect.objectContaining({
      source: 'opencode',
      total: 3,
      succeeded: 3,
      inputTokens: 920,
      cachedInputTokens: 330,
      outputTokens: 82,
      reasoningTokens: 12,
      unknownInput: 0,
      unknownOutput: 0
    })]);
  } finally {
    await pool.close();
    await store.close();
  }
}, 20000);

it('never retries content-policy 400s, handles oversized 400 stream_options retries, meters >2 MiB JSON, and preserves acceptance receipt instrumentation', async () => {
  const { createReceiptRecorder, instrument } = await import('../../proof/opencode-receipts.mjs');
  const recorder = await createReceiptRecorder();
  const dir = await makeTemp('grunt-opencode-plugin-edges-');
  const pluginPath = join(dir, 'grunt-opencode-runtime.mjs');
  const driverPath = join(dir, 'driver.mjs');
  await writeFile(pluginPath, instrument(await loadOpenCodeRuntimePlugin(), recorder.endpoint), { mode: 0o600 });
  await writeFile(driverPath, `
import pluginFactory from ${JSON.stringify(pluginPath)};
const encoder = new TextEncoder();
const calls = [];
const realFetch = globalThis.fetch;
let mode = 'policy-400';

globalThis.fetch = async (url, init) => {
  const href = typeof url === 'string' ? url : url.url;
  if (href.startsWith('http://127.0.0.1:')) return realFetch(url, init);
  const body = JSON.parse(init.body);
  calls.push({ mode, hasStreamOptions: Boolean(body.stream_options) });
  if (mode === 'policy-400') {
    return new Response(JSON.stringify({ error: { type: 'ContentFilterError', message: 'Blocked by content policy' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-policy' }
    });
  }
  if (mode === 'plain-content-filter') {
    return new Response('ContentFilterError: unsupported stream_options', {
      status: 400, headers: { 'content-type': 'text/plain', 'x-opencode-log-id': 'log-plain-cf' }
    });
  }
  if (mode === 'content-policy-so') {
    return new Response(JSON.stringify({ error: { message: 'Blocked by content policy: stream_options is unsupported' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-content-policy-so' }
    });
  }
  if (mode === 'prompt-policy-so') {
    return new Response(JSON.stringify({ error: { message: 'Blocked by prompt policy: stream_options is unsupported' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-prompt-policy-so' }
    });
  }
  if (mode === 'content-policy-violating') {
    return new Response(JSON.stringify({ error: { message: 'Request rejected for violating our content policy (stream_options)' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-content-policy-violating' }
    });
  }
  if (mode === 'content-policy-comply') {
    return new Response(JSON.stringify({ error: { message: 'Request blocked because it does not comply with our content policy; stream_options not supported' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-content-policy-comply' }
    });
  }
  if (mode === 'content-policy-breach') {
    return new Response(JSON.stringify({ error: { message: 'This request breaches our content policy (stream_options)' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-content-policy-breach' }
    });
  }
  if (mode === 'content-policy-object-blocked') {
    return new Response(JSON.stringify({ error: { message: 'We blocked this request under our content policy (stream_options)' } }), {
      status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-content-policy-object-blocked' }
    });
  }
  if (mode === 'field-rejected-policy-doc') {
    if (body.stream_options?.include_usage === true) {
      return new Response(JSON.stringify({ error: { message: 'Unsupported stream_options: see our content policy to see which fields are rejected.' } }), {
        status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-field-rejected-400' }
      });
    }
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":7}}\\n\\ndata: [DONE]\\n\\n', {
      status: 200, headers: { 'content-type': 'text/event-stream', 'x-opencode-log-id': 'log-field-rejected-200' }
    });
  }
  if (mode === 'oversized-so') {
    if (body.stream_options?.include_usage === true) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":{"message":"Unknown field stream_options","pad":"'));
          for (let i = 0; i < 16; i++) controller.enqueue(encoder.encode('y'.repeat(16384)));
          controller.enqueue(encoder.encode('"}}'));
          controller.close();
        }
      }), { status: 400, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-so-400' } });
    }
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":140,"completion_tokens":18}}\\n\\ndata: [DONE]\\n\\n', {
      status: 200, headers: { 'content-type': 'text/event-stream', 'x-opencode-log-id': 'log-so-200' }
    });
  }
  if (mode === 'large-json') {
    const bigText = 'nested "usage":{"prompt_tokens":999999,"completion_tokens":999999} ' + 'b'.repeat(2_300_000);
    const full = JSON.stringify({
      id: 'chatcmpl-large',
      choices: [{ index: 0, message: { role: 'assistant', content: bigText } }],
      usage: { prompt_tokens: 1800, completion_tokens: 420, prompt_tokens_details: { cached_tokens: 600 } }
    });
    return new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < full.length; i += 65537) controller.enqueue(encoder.encode(full.slice(i, i + 65537)));
        controller.close();
      }
    }), { status: 200, headers: { 'content-type': 'application/json', 'x-opencode-log-id': 'log-large-json' } });
  }
  throw new Error('unexpected mode ' + mode);
};

const plugin = await pluginFactory({ directory: ${JSON.stringify(dir)} });
const cfg = { provider: { opencode: {} } };
plugin.config(cfg);
const f = cfg.provider.opencode.options.fetch;

// 1. Content-policy 400 must NOT retry and must preserve the original body + receipt.
const policyRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (policyRes.status !== 400) throw new Error('expected 400, got ' + policyRes.status);
const policyBody = await policyRes.json();
if (policyBody.error?.type !== 'ContentFilterError') throw new Error('missing policy error body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 1b. Plain-text ContentFilterError mentioning stream_options must NOT retry.
mode = 'plain-content-filter';
const plainCfRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (plainCfRes.status !== 400) throw new Error('expected 400 for plain content filter, got ' + plainCfRes.status);
if ((await plainCfRes.text()) !== 'ContentFilterError: unsupported stream_options') throw new Error('wrong plain content filter body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 1c. JSON content-policy and prompt-policy refusals mentioning stream_options must NOT retry.
mode = 'content-policy-so';
const cpRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (cpRes.status !== 400) throw new Error('expected 400 for content-policy refusal, got ' + cpRes.status);
const cpBody = await cpRes.json();
if (cpBody.error?.message !== 'Blocked by content policy: stream_options is unsupported') throw new Error('wrong content-policy refusal body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

mode = 'prompt-policy-so';
const ppRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (ppRes.status !== 400) throw new Error('expected 400 for prompt-policy refusal, got ' + ppRes.status);
const ppBody = await ppRes.json();
if (ppBody.error?.message !== 'Blocked by prompt policy: stream_options is unsupported') throw new Error('wrong prompt-policy refusal body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

mode = 'content-policy-violating';
const cpViolatingRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (cpViolatingRes.status !== 400) throw new Error('expected 400 for violating-content-policy refusal, got ' + cpViolatingRes.status);
const cpViolatingBody = await cpViolatingRes.json();
if (cpViolatingBody.error?.message !== 'Request rejected for violating our content policy (stream_options)') throw new Error('wrong violating-content-policy refusal body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

mode = 'content-policy-comply';
const cpComplyRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (cpComplyRes.status !== 400) throw new Error('expected 400 for comply-content-policy refusal, got ' + cpComplyRes.status);
const cpComplyBody = await cpComplyRes.json();
if (cpComplyBody.error?.message !== 'Request blocked because it does not comply with our content policy; stream_options not supported') throw new Error('wrong comply-content-policy refusal body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

mode = 'content-policy-breach';
const cpBreachRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (cpBreachRes.status !== 400) throw new Error('expected 400 for breach-content-policy refusal, got ' + cpBreachRes.status);
const cpBreachBody = await cpBreachRes.json();
if (cpBreachBody.error?.message !== 'This request breaches our content policy (stream_options)') throw new Error('wrong breach-content-policy refusal body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

mode = 'content-policy-object-blocked';
const cpObjBlockedRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (cpObjBlockedRes.status !== 400) throw new Error('expected 400 for object-blocked content-policy refusal, got ' + cpObjBlockedRes.status);
const cpObjBlockedBody = await cpObjBlockedRes.json();
if (cpObjBlockedBody.error?.message !== 'We blocked this request under our content policy (stream_options)') throw new Error('wrong object-blocked content-policy refusal body');
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 1d. stream_options rejection pointing to content policy for rejected fields MUST retry.
mode = 'field-rejected-policy-doc';
const fieldRejectedRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (fieldRejectedRes.status !== 200) throw new Error('expected 200 after retry for field-rejected-policy-doc, got ' + fieldRejectedRes.status);
await fieldRejectedRes.text();
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 2. Oversized stream_options 400 retries once without stalling, records receipt, and taps SSE usage.
mode = 'oversized-so';
const retryRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (retryRes.status !== 200) throw new Error('expected 200 after retry, got ' + retryRes.status);
await retryRes.text();
plugin['tool.execute.after']({ tool: 'grunt_read_file' });

// 3. Large (>2 MiB) JSON response reaches caller intact, records receipt, and emits top-level usage.
mode = 'large-json';
const bigRes = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: false }) });
if (bigRes.status !== 200) throw new Error('expected 200 for large JSON');
const bigJson = await bigRes.json();
if (bigJson.choices[0].message.content.length < 2_300_000) throw new Error('truncated large JSON');

// Wait briefly for eager tapStream background tasks to flush GRUNT_ACP_USAGE_END.
await new Promise(resolve => setTimeout(resolve, 50));
process.stdout.write(JSON.stringify(calls));
`, { mode: 0o600 });

  try {
    const run = await promisify(execFile)(process.execPath, [driverPath], { encoding: 'utf8', timeout: 10000 });
    expect(JSON.parse(run.stdout)).toEqual([
      { mode: 'policy-400', hasStreamOptions: true },
      { mode: 'plain-content-filter', hasStreamOptions: true },
      { mode: 'content-policy-so', hasStreamOptions: true },
      { mode: 'prompt-policy-so', hasStreamOptions: true },
      { mode: 'content-policy-violating', hasStreamOptions: true },
      { mode: 'content-policy-comply', hasStreamOptions: true },
      { mode: 'content-policy-breach', hasStreamOptions: true },
      { mode: 'content-policy-object-blocked', hasStreamOptions: true },
      { mode: 'field-rejected-policy-doc', hasStreamOptions: true },
      { mode: 'field-rejected-policy-doc', hasStreamOptions: false },
      { mode: 'oversized-so', hasStreamOptions: true },
      { mode: 'oversized-so', hasStreamOptions: false },
      { mode: 'large-json', hasStreamOptions: false }
    ]);
    const usages = run.stderr.split('\n').map(parseAcpUsage).filter(Boolean);
    expect(usages).toEqual([
      { inputTokens: 50, outputTokens: 7 },
      { inputTokens: 140, outputTokens: 18 },
      { inputTokens: 1800, outputTokens: 420, cachedInputTokens: 600 }
    ]);
    expect(recorder.receipts).toEqual([
      { status: 400, logId: 'log-policy', errorType: 'ContentFilterError' },
      { status: 400, logId: 'log-plain-cf' },
      { status: 400, logId: 'log-content-policy-so' },
      { status: 400, logId: 'log-prompt-policy-so' },
      { status: 400, logId: 'log-content-policy-violating' },
      { status: 400, logId: 'log-content-policy-comply' },
      { status: 400, logId: 'log-content-policy-breach' },
      { status: 400, logId: 'log-content-policy-object-blocked' },
      { status: 200, logId: 'log-field-rejected-200' },
      { status: 200, logId: 'log-so-200' },
      { status: 200, logId: 'log-large-json' }
    ]);
  } finally {
    recorder.server.close();
  }
});

it.skipIf(!realBwrap)('waits for delayed OpenCode ACP tool-turn usage (>300ms) and prevents late frames from landing on the resumed turn', async () => {
  const backend = realBwrap!;

  const configDir = await makeTemp('grunt-opencode-delayed-');
  const diagDir = await makeTemp('grunt-opencode-delayed-diag-');
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });

  const acpScript = [
    '#!/usr/bin/env node',
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let server;',
    'rl.on("line", async line => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
    '  } else if (msg.method === "session/new") {',
    '    server = msg.params.mcpServers[0];',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_delayed" } }));',
    '  } else if (msg.method === "session/prompt") {',
    '    console.error("GRUNT_ACP_USAGE_START 1");',
    '    setTimeout(() => {',
    '      console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 1, inputTokens: 200, outputTokens: 20 }));',
    '      console.error("GRUNT_ACP_USAGE_END 1");',
    '    }, 320);',
    '    const response = await fetch(server.url, {',
    '      method: "POST",',
    '      headers: { ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), Accept: "application/json, text/event-stream", "Content-Type": "application/json" },',
    '      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { query: "q" } } })',
    '    });',
    '    const toolText = (await response.json()).result.content[0].text;',
    '    // Emit a stray late usage tagged with id 1 after turn 2 starts; it must be ignored.',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 1, inputTokens: 999, outputTokens: 99 }));',
    '    console.error("GRUNT_ACP_USAGE_START 2");',
    '    setTimeout(() => {',
    '      console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 2, inputTokens: 300, outputTokens: 30 }));',
    '      console.error("GRUNT_ACP_USAGE_END 2");',
    '    }, 60);',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_delayed", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + toolText } } } }));',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
    '  }',
    '});'
  ].join('\n') + '\n';

  const srcDir = await makeTemp('grunt-opencode-delayed-pack-');
  await writeFile(join(srcDir, 'mock-opencode'), acpScript, { mode: 0o755 });
  const tarPath = join(srcDir, 'mock-opencode.tar.gz');
  execFileSync('tar', ['-czf', tarPath, '-C', srcDir, 'mock-opencode']);
  const archiveBytes = await readFile(tarPath);

  const adapter: DeclarativeAppAdapter = {
    id: 'opencode', kind: 'model', tier: 'experimental', weight: 0.01, modalities: ['text'],
    model: 'deepseek-v4.1-flash-free', install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'archive', urls: { 'linux-x64': 'https://releases.opencode.example/d.tar.gz', 'linux-arm64': 'https://releases.opencode.example/d.tar.gz' }, bin: 'mock-opencode' },
      auth: { type: 'none' }, transport: { type: 'acp', args: ['acp'] }, mcpToolProxy: 'acp-http',
      disclosure: 'Delayed OpenCode ACP fixture.', policyVersion: '2026-11-15', policyUrl: 'https://opencode.example/privacy', name: 'OpenCode'
    }
  };
  await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await setupDeclarativeApp(adapter, { directory: configDir, squire: {}, notify: () => {}, background: true, backend, fetcher: async () => new Response(archiveBytes, { status: 200 }) });

  const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend, acpStderr: openCodeAcpStderr });
  const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }) });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool, { cwd: configDir });
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  try {
    const first = await send({ model: 'opencode', messages: [{ role: 'user', content: 'q' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.usage).toEqual({ prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 });
    const [call] = firstJson.choices[0].message.tool_calls;

    const second = await send({
      model: 'opencode', tools,
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'res' }
      ]
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.usage).toEqual({ prompt_tokens: 300, completion_tokens: 30, total_tokens: 330 });

    const events = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=50')).json();
    const finishes = events.events.filter((e: { type: string }) => e.type === 'attempt.finish');
    expect(finishes).toEqual([
      expect.objectContaining({ source: 'opencode', inputTokens: 200, outputTokens: 20 }),
      expect.objectContaining({ source: 'opencode', inputTokens: 300, outputTokens: 30 })
    ]);
  } finally {
    await pool.close();
    await store.close();
  }
}, 20000);

it('bounds read-ahead and propagates cancellation, skips echoed-request 400 retries, and meters nested response.usage in OpenCode plugin', async () => {
  const dir = await makeTemp('grunt-opencode-backpressure-');
  const pluginPath = join(dir, 'grunt-opencode-runtime.mjs');
  const driverPath = join(dir, 'driver.mjs');
  await writeFile(pluginPath, await loadOpenCodeRuntimePlugin(), { mode: 0o600 });
  await writeFile(driverPath, `
import pluginFactory from ${JSON.stringify(pluginPath)};
const encoder = new TextEncoder();
let pulled = 0;
let cancelled = false;
let mode = 'backpressure';
const calls = [];

globalThis.fetch = async (_url, init) => {
  calls.push(mode);
  if (mode === 'backpressure') {
    const chunk = encoder.encode('data: {"choices":[{"delta":{"content":"' + 'x'.repeat(65000) + '"}}]}\\n\\n');
    let remaining = 128;
    return new Response(new ReadableStream({
      pull(controller) {
        pulled++;
        if (remaining-- > 0) controller.enqueue(chunk);
        else controller.close();
      },
      cancel() { cancelled = true; }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  if (mode === 'echo-400') {
    return Response.json({
      error: { type: 'invalid_request_error', message: 'Context length exceeded' },
      request: { stream: true, stream_options: { include_usage: true } }
    }, { status: 400 });
  }
  const nested = JSON.stringify({
    response: {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'z'.repeat(2_200_000) }] }],
      usage: { input_tokens: 321, output_tokens: 54 }
    }
  });
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < nested.length; i += 65537) controller.enqueue(encoder.encode(nested.slice(i, i + 65537)));
      controller.close();
    }
  }), { status: 200, headers: { 'content-type': 'application/json' } });
};

const plugin = await pluginFactory({ directory: ${JSON.stringify(dir)} });
const cfg = { provider: { opencode: {} } };
plugin.config(cfg);
const f = cfg.provider.opencode.options.fetch;

// 1. Unread 8 MiB SSE body must not pull ahead; cancelling must propagate immediately.
const unread = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
await new Promise(resolve => setTimeout(resolve, 40));
const pulledBeforeCancel = pulled;
await unread.body.cancel('stop');
plugin['tool.execute.after']({ tool: 'grunt_read' });

// 2. Context-length 400 echoing stream_options must NOT retry.
mode = 'echo-400';
const echoed = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (echoed.status !== 400) throw new Error('expected 400');
await echoed.json();
plugin['tool.execute.after']({ tool: 'grunt_read' });

// 3. Large nested response.usage JSON body must meter 321/54.
mode = 'nested-json';
const nestedRes = await f('https://opencode.ai/zen/v1/responses', { method: 'POST', body: JSON.stringify({ model: 'm', stream: false }) });
const nestedJson = await nestedRes.json();
if (nestedJson.response.output[0].content[0].text.length !== 2_200_000) throw new Error('truncated nested JSON');
process.stdout.write(JSON.stringify({ pulledBeforeCancel, cancelled, calls }));
`, { mode: 0o600 });

  const run = await promisify(execFile)(process.execPath, [driverPath], { encoding: 'utf8', timeout: 10000 });
  const result = JSON.parse(run.stdout);
  expect(result.pulledBeforeCancel).toBeLessThanOrEqual(2);
  expect(result.cancelled).toBe(true);
  expect(result.calls).toEqual(['backpressure', 'echo-400', 'nested-json']);
  const usages = run.stderr.split('\n').map(parseAcpUsage).filter(Boolean);
  expect(usages).toEqual([{ inputTokens: 321, outputTokens: 54 }]);
});

it.skipIf(!realBwrap)('keeps post-USAGE_END step-finish fallback usage eligible on OpenCode ACP tool sessions, deduplicates wire usage, and ignores malformed IDs', async () => {
  const backend = realBwrap!;

  const configDir = await makeTemp('grunt-opencode-fallback-');
  const diagDir = await makeTemp('grunt-opencode-fallback-diag-');
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });

  const acpScript = [
    '#!/usr/bin/env node',
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let server;',
    'rl.on("line", async line => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
    '  } else if (msg.method === "session/new") {',
    '    server = msg.params.mcpServers[0];',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_fallback" } }));',
    '  } else if (msg.method === "session/prompt") {',
    '    // Turn 1: stream ends without wire usage, then step-finish fallback arrives after USAGE_END.',
    '    console.error("GRUNT_ACP_USAGE_START 1");',
    '    console.error("GRUNT_ACP_USAGE_END 1");',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: "bad", inputTokens: 777, outputTokens: 77 }));',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 1, inputTokens: 150, outputTokens: 15 }));',
    '    // Duplicate for id 1 must be deduplicated.',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 1, inputTokens: 150, outputTokens: 15 }));',
    '    const response = await fetch(server.url, {',
    '      method: "POST",',
    '      headers: { ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), Accept: "application/json, text/event-stream", "Content-Type": "application/json" },',
    '      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { query: "q" } } })',
    '    });',
    '    const toolText = (await response.json()).result.content[0].text;',
    '    // Turn 2: stream ends without wire usage, then step-finish fallback arrives after USAGE_END.',
    '    console.error("GRUNT_ACP_USAGE_START 2");',
    '    console.error("GRUNT_ACP_USAGE_END 2");',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 2, inputTokens: 260, outputTokens: 26 }));',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_fallback", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + toolText } } } }));',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
    '  }',
    '});'
  ].join('\n') + '\n';

  const srcDir = await makeTemp('grunt-opencode-fallback-pack-');
  await writeFile(join(srcDir, 'mock-opencode'), acpScript, { mode: 0o755 });
  const tarPath = join(srcDir, 'mock-opencode.tar.gz');
  execFileSync('tar', ['-czf', tarPath, '-C', srcDir, 'mock-opencode']);
  const archiveBytes = await readFile(tarPath);

  const adapter: DeclarativeAppAdapter = {
    id: 'opencode', kind: 'model', tier: 'experimental', weight: 0.01, modalities: ['text'],
    model: 'deepseek-v4.1-flash-free', install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'archive', urls: { 'linux-x64': 'https://releases.opencode.example/fb.tar.gz', 'linux-arm64': 'https://releases.opencode.example/fb.tar.gz' }, bin: 'mock-opencode' },
      auth: { type: 'none' }, transport: { type: 'acp', args: ['acp'] }, mcpToolProxy: 'acp-http',
      disclosure: 'Fallback OpenCode ACP fixture.', policyVersion: '2026-11-15', policyUrl: 'https://opencode.example/privacy', name: 'OpenCode'
    }
  };
  await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await setupDeclarativeApp(adapter, { directory: configDir, squire: {}, notify: () => {}, background: true, backend, fetcher: async () => new Response(archiveBytes, { status: 200 }) });

  const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend, acpStderr: openCodeAcpStderr });
  const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }) });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool, { cwd: configDir });
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  try {
    const first = await send({ model: 'opencode', messages: [{ role: 'user', content: 'q' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.usage).toEqual({ prompt_tokens: 150, completion_tokens: 15, total_tokens: 165 });
    const [call] = firstJson.choices[0].message.tool_calls;

    const second = await send({
      model: 'opencode', tools,
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'res' }
      ]
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.usage).toEqual({ prompt_tokens: 260, completion_tokens: 26, total_tokens: 286 });

    const events = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=50')).json();
    const finishes = events.events.filter((e: { type: string }) => e.type === 'attempt.finish');
    expect(finishes).toEqual([
      expect.objectContaining({ source: 'opencode', inputTokens: 150, outputTokens: 15 }),
      expect.objectContaining({ source: 'opencode', inputTokens: 260, outputTokens: 26 })
    ]);
  } finally {
    await pool.close();
    await store.close();
  }
}, 20000);

it('handles truncated echoes, malformed 400 bodies, string errors, and escaped SSE usage keys in the OpenCode runtime plugin', async () => {
  // Truncated echoed prompt (no retry), string-valued error (retries), escaped SSE usage key.
  const dir = await makeTemp('grunt-opencode-str-err-');
  const pluginPath = join(dir, 'grunt-opencode-runtime.mjs');
  const driverPath = join(dir, 'driver.mjs');
  await writeFile(pluginPath, await loadOpenCodeRuntimePlugin(), { mode: 0o600 });
  await writeFile(driverPath, `
import pluginFactory from ${JSON.stringify(pluginPath)};
const encoder = new TextEncoder();
let mode = 'truncated-echo';
const calls = [];
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ mode, hasStreamOptions: Boolean(body.stream_options) });
    if (mode === 'truncated-echo') {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"error":{"type":"invalid_request_error","message":"Context length exceeded"},"request":{"messages":[{"role":"user","content":"Unknown field: stream_options '));
          for (let i = 0; i < 10; i++) controller.enqueue(encoder.encode('q'.repeat(16384)));
          controller.enqueue(encoder.encode('"}]}}'));
          controller.close();
        }
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-detail') {
      return new Response('{"detail":[}]}', { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-complete-context') {
      if (!body.stream_options) return Response.json({ choices: [{ message: { content: 'unexpected retry' } }] }, { status: 200 });
      return new Response('{"error":{"message":"Maximum context length exceeded"},"echo":"Unknown field: stream_options"', { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'malformed-complete-json-ct') {
      if (!body.stream_options) return Response.json({ choices: [{ message: { content: 'unexpected retry' } }] }, { status: 200 });
      return new Response('malformed: context length exceeded (Unknown field: stream_options)', { status: 400, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'policy-code') {
      return Response.json({ error: { code: 'content_policy', message: 'Unknown field: stream_options' } }, { status: 400 });
    }
    if (body.stream_options?.include_usage === true) {
      return Response.json({ error: 'Unknown field: stream_options' }, { status: 400 });
    }
    return new Response('data: {"choices":[],"\\\\u0075sage":{"prompt_tokens":88,"completion_tokens":12}}\\n\\ndata: [DONE]\\n\\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    });
};
const plugin = await pluginFactory({ directory: ${JSON.stringify(dir)} });
const cfg = { provider: { opencode: {} } };
plugin.config(cfg);
const f = cfg.provider.opencode.options.fetch;
const expectedBodies = {
  'malformed-complete-context': '{"error":{"message":"Maximum context length exceeded"},"echo":"Unknown field: stream_options"',
  'malformed-complete-json-ct': 'malformed: context length exceeded (Unknown field: stream_options)'
};
for (const nextMode of ['truncated-echo', 'malformed-detail', 'malformed-complete-context', 'malformed-complete-json-ct', 'policy-code']) {
  mode = nextMode;
  const r = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
  if (r.status !== 400) throw new Error('expected 400 for ' + nextMode);
  const bodyText = await r.text();
  if (expectedBodies[nextMode] && bodyText !== expectedBodies[nextMode]) {
    throw new Error('body mismatch for ' + nextMode + ': ' + bodyText);
  }
  plugin['tool.execute.after']({ tool: 'grunt_read' });
}
mode = 'string-error';
const r2 = await f('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'm', stream: true }) });
if (r2.status !== 200) throw new Error('expected 200');
await r2.text();
process.stdout.write(JSON.stringify(calls));
`, { mode: 0o600 });

  const pluginRun = await promisify(execFile)(process.execPath, [driverPath], { encoding: 'utf8', timeout: 10000 });
  expect(JSON.parse(pluginRun.stdout)).toEqual([
    { mode: 'truncated-echo', hasStreamOptions: true },
    { mode: 'malformed-detail', hasStreamOptions: true },
    { mode: 'malformed-complete-context', hasStreamOptions: true },
    { mode: 'malformed-complete-json-ct', hasStreamOptions: true },
    { mode: 'policy-code', hasStreamOptions: true },
    { mode: 'string-error', hasStreamOptions: true },
    { mode: 'string-error', hasStreamOptions: false }
  ]);
  expect(pluginRun.stderr.split('\n').map(parseAcpUsage).filter(Boolean)).toEqual([
    { inputTokens: 88, outputTokens: 12 }
  ]);
});

it.skipIf(!realBwrap)('backfills the originating attempt when OpenCode emits fallback usage after tool publication', async () => {
  const backend = realBwrap!;
  // End-to-end ACP event order: Turn 1 publishes tool call & writes attempt.finish before fallback arrives.
  const configDir = await makeTemp('grunt-opencode-postpub-');
  const diagDir = await makeTemp('grunt-opencode-postpub-diag-');
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });

  const acpScript = [
    '#!/usr/bin/env node',
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin });',
    'let server;',
    'rl.on("line", async line => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
    '  } else if (msg.method === "session/new") {',
    '    server = msg.params.mcpServers[0];',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_postpub" } }));',
    '  } else if (msg.method === "session/prompt") {',
    '    // Turn 1 ends stream with no wire usage and calls tools/call; fallback arrives only after tool result resumes.',
    '    console.error("GRUNT_ACP_USAGE_START 1");',
    '    console.error("GRUNT_ACP_USAGE_END 1");',
    '    const response = await fetch(server.url, {',
    '      method: "POST",',
    '      headers: { ...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])), Accept: "application/json, text/event-stream", "Content-Type": "application/json" },',
    '      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { query: "q" } } })',
    '    });',
    '    const toolText = (await response.json()).result.content[0].text;',
    '    // Fallback usage for response 1 arrives AFTER Turn 1 was already published and flushed.',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 1, inputTokens: 200, outputTokens: 20, cachedInputTokens: 50, reasoningTokens: 4 }));',
    '    // Turn 2 emits its own usage.',
    '    console.error("GRUNT_ACP_USAGE_START 2");',
    '    console.error("GRUNT_ACP_USAGE " + JSON.stringify({ id: 2, inputTokens: 300, outputTokens: 30 }));',
    '    console.error("GRUNT_ACP_USAGE_END 2");',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_postpub", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + toolText } } } }));',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
    '  }',
    '});'
  ].join('\n') + '\n';

  const srcDir = await makeTemp('grunt-opencode-postpub-pack-');
  await writeFile(join(srcDir, 'mock-opencode'), acpScript, { mode: 0o755 });
  const tarPath = join(srcDir, 'mock-opencode.tar.gz');
  execFileSync('tar', ['-czf', tarPath, '-C', srcDir, 'mock-opencode']);
  const archiveBytes = await readFile(tarPath);

  const adapter: DeclarativeAppAdapter = {
    id: 'opencode', kind: 'model', tier: 'experimental', weight: 0.01, modalities: ['text'],
    model: 'deepseek-v4.1-flash-free', install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'archive', urls: { 'linux-x64': 'https://releases.opencode.example/pp.tar.gz', 'linux-arm64': 'https://releases.opencode.example/pp.tar.gz' }, bin: 'mock-opencode' },
      auth: { type: 'none' }, transport: { type: 'acp', args: ['acp'] }, mcpToolProxy: 'acp-http',
      disclosure: 'Post-publication fallback OpenCode ACP fixture.', policyVersion: '2026-11-15', policyUrl: 'https://opencode.example/privacy', name: 'OpenCode'
    }
  };
  await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await setupDeclarativeApp(adapter, { directory: configDir, squire: {}, notify: () => {}, background: true, backend, fetcher: async () => new Response(archiveBytes, { status: 200 }) });

  const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend, acpStderr: openCodeAcpStderr });
  const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }) });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool, { cwd: configDir });
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-grunt-caller': 'eval-postpub' }, body: JSON.stringify(body)
  });
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  const { diagnosticTotals } = await import('../eval/diagnostics.mjs') as {
    diagnosticTotals: (callers: string[], since: number) => { read(event: unknown): void; get(caller: string): Record<string, unknown> };
  };
  const startedAt = Date.now() - 1000;
  const liveEval = diagnosticTotals(['eval-postpub'], startedAt);
  let cursor = '0';
  const readCursor = async (totals: { read(event: unknown): void }, after: string) => {
    const page = await (await app.request(`http://127.0.0.1:8788/v1/diagnostics/events?after=${after}&limit=500`)).json() as {
      events: unknown[]; nextCursor: string | null;
    };
    for (const ev of page.events) totals.read(ev);
    return page.nextCursor ?? after;
  };
  try {
    const first = await send({ model: 'opencode', messages: [{ role: 'user', content: 'q' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    const [call] = firstJson.choices[0].message.tool_calls;

    // Simulate the running eval cursor consuming Turn 1's unmetered attempt.finish before fallback arrives.
    cursor = await readCursor(liveEval, cursor);
    expect(liveEval.get('eval-postpub')).toMatchObject({ attempts: 1, metered: 0, inputTokens: 0, outputTokens: 0 });
    const beforeResume = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/summary')).json();
    expect(beforeResume.providers).toEqual([expect.objectContaining({ source: 'opencode', total: 1, unknownInput: 1 })]);

    const second = await send({
      model: 'opencode', tools,
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'res' }
      ]
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.usage).toEqual({ prompt_tokens: 300, completion_tokens: 30, total_tokens: 330 });

    // Resume the eval cursor from the previous position: it must observe Turn 1's backfill + Turn 2.
    await readCursor(liveEval, cursor);
    expect(liveEval.get('eval-postpub')).toMatchObject({ attempts: 2, metered: 2, inputTokens: 500, outputTokens: 50 });

    // A fresh eval cursor reading from seq 0 after backfill must see the exact same totals without double-counting.
    const freshEval = diagnosticTotals(['eval-postpub'], startedAt);
    await readCursor(freshEval, '0');
    expect(freshEval.get('eval-postpub')).toMatchObject({ attempts: 2, metered: 2, inputTokens: 500, outputTokens: 50 });

    const events = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=50')).json();
    const finishes = events.events.filter((e: { type: string }) => e.type === 'attempt.finish');
    expect(finishes).toEqual([
      expect.objectContaining({ source: 'opencode', inputTokens: 200, outputTokens: 20, cachedInputTokens: 50, reasoningTokens: 4 }),
      expect.objectContaining({ source: 'opencode', inputTokens: 300, outputTokens: 30 })
    ]);

    const summary = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/summary')).json();
    expect(summary.providers).toEqual([expect.objectContaining({
      source: 'opencode',
      total: 2,
      succeeded: 2,
      inputTokens: 500,
      cachedInputTokens: 50,
      outputTokens: 50,
      reasoningTokens: 4,
      unknownInput: 0,
      unknownOutput: 0
    })]);

    const metrics = await store.metrics();
    const attemptBucket = metrics.buckets.find(b => b.dimensions.type === 'attempt.finish' && b.dimensions.source === 'opencode');
    expect(attemptBucket).toMatchObject({
      count: 2,
      inputTokens: 500,
      cachedInputTokens: 50,
      outputTokens: 50,
      reasoningTokens: 4,
      unknownInput: 0,
      unknownOutput: 0
    });
  } finally {
    await pool.close();
    await store.close();
  }
}, 20000);

it('directly unit-tests extracted OpenCode plugin usage helpers, and native tool denial lifecycle', async () => {

  // Usage line bounds and schema validation.
  expect(formatAcpUsageLine({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 40, reasoningTokens: 6 }, 3))
    .toBe('GRUNT_ACP_USAGE {"id":3,"inputTokens":120,"outputTokens":30,"cachedInputTokens":40,"reasoningTokens":6}');
  // Cached count exceeding inputTokens is omitted; non-positive reqId is omitted.
  expect(formatAcpUsageLine({ inputTokens: 10, outputTokens: 5, cachedInputTokens: 11 }, 0))
    .toBe('GRUNT_ACP_USAGE {"inputTokens":10,"outputTokens":5}');
  expect(formatAcpUsageLine({ inputTokens: -1, outputTokens: 5 }, 1)).toBeUndefined();
  const capturedLines: string[] = [];
  expect(reportUsage({ inputTokens: 15, outputTokens: 4 }, 2, line => capturedLines.push(line))).toBe(true);
  expect(capturedLines).toEqual(['GRUNT_ACP_USAGE {"id":2,"inputTokens":15,"outputTokens":4}']);

  // Gemini usageMetadata and Anthropic message wire usage extraction.
  const geminiState = {};
  extractWireUsage({
    usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 40, thoughtsTokenCount: 15, cachedContentTokenCount: 100 }
  }, geminiState);
  expect(geminiState).toEqual({
    usage: { inputTokens: 250, outputTokens: 55, cachedInputTokens: 100, reasoningTokens: 15 }
  });

  const anthropicMsgState = {};
  extractWireUsage({
    type: 'message',
    usage: { input_tokens: 50, cache_read_input_tokens: 25, cache_creation_input_tokens: 10, output_tokens: 12 }
  }, anthropicMsgState);
  expect(anthropicMsgState).toEqual({
    usage: { inputTokens: 85, outputTokens: 12, cachedInputTokens: 25 }
  });

  expect(extractEventTokens({ input: 0, output: 0 })).toBeUndefined();
  expect(extractEventTokens({ input: 40, output: 10, reasoning: 3, cache: { read: 20, write: 5 } }))
    .toEqual({ inputTokens: 65, outputTokens: 13, cachedInputTokens: 20, reasoningTokens: 3 });

  const scanner = createJsonUsageScanner();
  scanner.write('{"type":"response.completed","response":{"usageMetadata":{"promptTokenCount":44,');
  scanner.write('"candidatesTokenCount":11}}}');
  expect(scanner.result()).toEqual({
    type: 'response.completed',
    response: { usageMetadata: { promptTokenCount: 44, candidatesTokenCount: 11 } }
  });

  expect(isStreamOptionsRejection({
    text: '{"error":{"param":"stream_options.include_usage","message":"not allowed"}}',
    json: { error: { param: 'stream_options.include_usage', message: 'not allowed' } },
    complete: true,
    isJsonContentType: true
  })).toBe(true);
  expect(isStreamOptionsRejection({
    text: '{"error":{"type":"PolicyError","param":"stream_options"}}',
    json: { error: { type: 'PolicyError', param: 'stream_options' } },
    complete: true,
    isJsonContentType: true
  })).toBe(false);

  // Direct in-process plugin hooks: ready file, Grunt MCP allow, native tool denial, single continuation, diagnostics.
  const dir = await makeTemp('grunt-opencode-direct-');
  const reports: string[] = [];
  let fetchCount = 0;
  const plugin = await createOpenCodeRuntimePlugin({
    directory: dir,
    report: line => reports.push(line),
    fetcher: (async () => {
      fetchCount++;
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok-' + fetchCount } }],
        usage: { prompt_tokens: 10 * fetchCount, completion_tokens: 2 * fetchCount }
      }), {
        status: fetchCount === 3 ? 429 : 200,
        headers: { 'content-type': 'application/json', ...(fetchCount === 3 ? { 'retry-after': '17' } : {}) }
      });
    }) as typeof fetch
  });

  const config: { provider: { opencode: { options?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } } } } = {
    provider: { opencode: {} }
  };
  plugin.config(config);
  expect(await readFile(join(dir, OPENCODE_RUNTIME_READY_FILE), 'utf8')).toBe('');
  const wrappedFetch = config.provider.opencode.options!.fetch!;

  // 1. Initial request allowed; unapproved retry without grunt_* tool or denial is blocked.
  const res1 = await wrappedFetch('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  await res1.json();
  await expect(wrappedFetch('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' }))
    .rejects.toThrow('OpenCode retry stopped');

  // 2. Grunt MCP tool execution passes and unlocks the next provider request.
  expect(() => plugin['tool.execute.before']({ tool: 'grunt_lookup' })).not.toThrow();
  plugin['tool.execute.after']({ tool: 'grunt_lookup' });
  const res2 = await wrappedFetch('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  await res2.json();

  // 3. Native tool in ACP_NATIVE_TOOL_NAMES is denied with grunt_* guidance, permits exactly one continuation, then emits GRUNT_ACP_NATIVE_ACTION on repeat.
  expect(() => plugin['tool.execute.before']({ tool: 'bash' }))
    .toThrow('Native tool "bash" is disabled in this session. Call the matching grunt_* tool instead.');
  expect(reports.filter(line => line.startsWith('GRUNT_ACP_NATIVE_ACTION'))).toEqual([]);

  const res3 = await wrappedFetch('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  expect(res3.status).toBe(429);
  expect(() => plugin['tool.execute.before']({ tool: 'edit' }))
    .toThrow('Native tool "edit" is disabled in this session. Call the matching grunt_* tool instead.');
  expect(() => plugin['tool.execute.before']({ tool: 'custom_unknown_tool' }))
    .toThrow('Native tool "custom_unknown_tool" is disabled in this session. Call the matching grunt_* tool instead.');
  expect(reports.filter(line => line.startsWith('GRUNT_ACP_NATIVE_ACTION'))).toEqual([
    'GRUNT_ACP_NATIVE_ACTION edit',
    'GRUNT_ACP_NATIVE_ACTION'
  ]);
  await expect(wrappedFetch('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' }))
    .rejects.toThrow('OpenCode retry stopped');

  plugin.event({ event: { type: 'session.status', properties: { status: { type: 'retry' } } } });
  plugin.event({ event: { type: 'session.error', properties: { error: { name: 'ContentFilterError' } } } });
  plugin.event({ event: { type: 'session.error', properties: { error: { name: 'ProviderAuthError' } } } });
  expect(reports).toEqual(expect.arrayContaining([
    'GRUNT_ACP_USAGE_START 1',
    'GRUNT_ACP_USAGE {"id":1,"inputTokens":10,"outputTokens":2}',
    'GRUNT_ACP_USAGE_END 1',
    'GRUNT_ACP_USAGE_START 2',
    'GRUNT_ACP_USAGE {"id":2,"inputTokens":20,"outputTokens":4}',
    'GRUNT_ACP_USAGE_END 2',
    'GRUNT_ACP_HTTP_429 17',
    'GRUNT_ACP_POLICY_REFUSAL',
    'GRUNT_ACP_AUTH_REQUIRED'
  ]));
});

it('copies and bundles the extracted OpenCode runtime plugin reliably in built dist/ and standalone daemon.mjs', async () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const devPlugin = await loadOpenCodeRuntimePlugin();
  expect(devPlugin).toContain('GRUNT_ACP_USAGE ');
  expect(devPlugin).toContain(OPENCODE_RUNTIME_READY_FILE);

  const existingDir = await makeTemp('grunt-opencode-existing-out-');
  const canaryFile = join(existingDir, 'keep.txt');
  await writeFile(canaryFile, 'preserve-existing-dir', 'utf8');
  const rejectedBuild = spawnSync(process.execPath, [join(repoRoot, 'scripts/build.mjs'), '--out-dir', existingDir], {
    cwd: repoRoot,
    encoding: 'utf8'
  });
  expect(rejectedBuild.status).not.toBe(0);
  expect(rejectedBuild.stderr).toMatch(/EEXIST/);
  expect(await readFile(canaryFile, 'utf8')).toBe('preserve-existing-dir');

  const tempPkg = await makeTemp('grunt-opencode-dist-build-');
  await Promise.all(['package.json', 'node_modules', 'registry'].map(entry =>
    symlink(join(repoRoot, entry), join(tempPkg, entry))
  ));
  const builtOutDir = join(tempPkg, 'dist');
  execFileSync(process.execPath, [join(repoRoot, 'scripts/build.mjs'), '--out-dir', builtOutDir], { cwd: repoRoot, stdio: 'pipe' });
  const distPluginPath = join(builtOutDir, 'local/opencode-runtime-plugin.mjs');
  expect(await readFile(distPluginPath, 'utf8')).toBe(devPlugin);

  // OpenCode's loader iterates every module export as a plugin factory, so the staged entry point must export only default.
  const stagedMod = await import(pathToFileURL(distPluginPath).href) as Record<string, unknown>;
  expect(Object.keys(stagedMod)).toEqual(['default']);
  expect(typeof stagedMod.default).toBe('function');

  const builtAppPath = join(builtOutDir, 'local/opencode-app.js');
  const builtAppSource = await readFile(builtAppPath, 'utf8');
  const { instrumentStagedPlugin } = await import('../../proof/opencode-receipts.mjs');
  expect(() => instrumentStagedPlugin(builtAppSource, 'http://127.0.0.1:9999/proof/receipt')).not.toThrow();
  const builtApp = await import(pathToFileURL(builtAppPath).href) as {
    loadOpenCodeRuntimePlugin(): Promise<string>;
  };
  expect(await builtApp.loadOpenCodeRuntimePlugin()).toBe(devPlugin);

  const opencodeBin = await executable('opencode').catch(() => undefined);
  if (opencodeBin) {
    const ocWorkspace = await makeTemp('grunt-opencode-real-loader-');
    const stagedPluginFile = join(ocWorkspace, 'grunt-opencode-runtime.mjs');
    await writeFile(stagedPluginFile, await builtApp.loadOpenCodeRuntimePlugin(), { mode: 0o600 });
    const child = spawn(opencodeBin, ['acp'], {
      cwd: ocWorkspace,
      env: {
        ...process.env,
        HOME: ocWorkspace,
        XDG_CONFIG_HOME: join(ocWorkspace, 'config'),
        XDG_DATA_HOME: join(ocWorkspace, 'data'),
        XDG_STATE_HOME: join(ocWorkspace, 'state'),
        npm_config_offline: 'true',
        OPENCODE_DB: ':memory:',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
        OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_AUTOCOMPACT: '1',
        OPENCODE_AUTH_CONTENT: '{}',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: 'opencode/big-pickle',
          small_model: 'opencode/big-pickle',
          enabled_providers: ['opencode'],
          provider: { opencode: { whitelist: ['big-pickle'] } },
          plugin: [stagedPluginFile],
          permission: { '*': { '*': 'deny', './**': 'deny' }, 'grunt_*': 'allow' },
          agent: { title: { disable: true } },
          snapshot: false,
          share: 'disabled'
        })
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timeout = setTimeout(() => rejectReady(new Error('Timed out waiting for OpenCode ACP session/new')), 15000);
        let stdout = '';
        let sentSessionNew = false;
        child.on('error', err => {
          clearTimeout(timeout);
          rejectReady(err);
        });
        child.stdout.on('data', chunk => {
          stdout += String(chunk);
          for (const line of stdout.split('\n')) {
            if (!line.trim()) continue;
            try {
              const msg = JSON.parse(line) as { id?: number; error?: unknown };
              if (msg.id === 1 && !sentSessionNew) {
                sentSessionNew = true;
                child.stdin.write(JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'session/new',
                  params: { cwd: ocWorkspace, mcpServers: [] }
                }) + '\n');
              } else if (msg.id === 2) {
                clearTimeout(timeout);
                if (msg.error) rejectReady(new Error(JSON.stringify(msg.error)));
                else resolveReady();
                return;
              }
            } catch { /* wait for complete JSON-RPC line */ }
          }
        });
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: 1, clientCapabilities: {} }
        }) + '\n');
      });
      await expect(access(join(ocWorkspace, OPENCODE_RUNTIME_READY_FILE))).resolves.toBeUndefined();
      const logDir = join(ocWorkspace, 'data/opencode/log');
      const logFiles = await readdir(logDir).catch(() => []);
      for (const file of logFiles) {
        const logText = await readFile(join(logDir, file), 'utf8');
        expect(logText).not.toContain('Plugin export is not a function');
        expect(logText).not.toMatch(/level=ERROR.*plugin/i);
      }
    } finally {
      child.kill();
    }
  }

  // Verify the built daemon.mjs copied to an isolated folder with no sibling plugin file still embeds the plugin source.
  // This reuses the single build above; daemon-bundle.test.ts covers the --daemon-only entry point.
  const isolated = await makeTemp('grunt-opencode-daemon-isolated-');
  const standaloneDaemon = join(isolated, 'daemon.mjs');
  await copyFile(join(builtOutDir, 'local/daemon.mjs'), standaloneDaemon);
  const daemonSource = await readFile(standaloneDaemon, 'utf8');
  expect(daemonSource).toContain('GRUNT_ACP_USAGE ');
  expect(daemonSource).toContain(OPENCODE_RUNTIME_READY_FILE);
}, 60000);

it('records OpenCode verified credential inside opencode-app rather than app-sandbox.sandboxInvocation', async () => {
  const dir = await makeTemp('grunt-opencode-cred-');
  const authJson = JSON.stringify({ opencode: { type: 'api', key: 'oc-secret-key-123' } });
  let sandboxRecorded: { id: string; version: string } | undefined;
  await withVerifiedCredentialCapture(
    (id, version) => { sandboxRecorded = { id, version }; },
    async () => {
      await sandbox.sandboxInvocation('/bin/true', [], {
        mode: 'run',
        pkgDir: dir,
        workDir: dir,
        env: { OPENCODE_AUTH_CONTENT: authJson }
      }, { kind: 'sandbox-exec', binary: '/usr/bin/sandbox-exec' });
    }
  );
  expect(sandboxRecorded).toBeUndefined();

  const installed = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === 'opencode');
  if (!isDeclarativeAppAdapter(installed)) throw new Error('Missing OpenCode app migration');
  const paths = await sandbox.prepareAppDirectories('opencode', dir);
  await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
  await writeFile(join(paths.pkg, 'opencode'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await sandbox.writeAppState('opencode', {
    version: 1,
    binaryRelPath: 'opencode',
    installedAt: '2026-12-06T00:00:00Z',
    installerFingerprint: sandbox.installerFingerprint(installed.declarativeApp.installer)
  }, dir);
  await recordDataSharingConsent(dir, ['opencode'], [declarativeAppDataSharingPolicy(installed)]);
  vi.stubEnv('OPENCODE_AUTH_CONTENT', authJson);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    opencode: { models: {
      'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', cost: { input: 0, output: 0 }, limit: { context: 200000 } }
    } }
  })));
  const source = openCodeApp(dir, () => ['deepseek-v4.1-flash-free']);
  try {
    let captured: { id: string; version: string } | undefined;
    await withVerifiedCredentialCapture(
      (id, version) => { captured = { id, version }; },
      async () => {
        await source.complete({
          model: 'opencode',
          cwd: dir,
          messages: [{ role: 'user', content: 'Say OK' }],
          tools: [],
          stream: false
        }, AbortSignal.timeout(5000)).catch(() => {});
      }
    );
    expect(captured).toEqual({
      id: 'opencode',
      version: openCodeApiKeyVersion('oc-secret-key-123')
    });
  } finally {
    vi.unstubAllEnvs();
    await source.close();
  }
});

it('readOpenCodeLogin rejects symlinks and non-0600 grants while reading safe native auth and effective version', async () => {
  const dir = await makeTemp('grunt-opencode-auth-');
  const xdgData = await makeTemp('grunt-opencode-xdg-');
  vi.stubEnv('XDG_DATA_HOME', xdgData);
  vi.stubEnv('OPENCODE_AUTH_CONTENT', '');

  const target = join(dir, 'target.json');
  await writeFile(target, JSON.stringify({ provider: { opencode: { options: { apiKey: 'symlink-secret' } } } }), { mode: 0o600 });
  const grantPath = join(dir, 'opencode-free.json');
  await symlink(target, grantPath);
  expect(await readOpenCodeLogin(dir)).toEqual({});
  expect(await readOpenCodeEffectiveVersion(dir)).toBeUndefined();

  await rm(grantPath);
  await writeFile(grantPath, JSON.stringify({ provider: { opencode: { options: { apiKey: 'world-readable' } } } }), { mode: 0o644 });
  await chmod(grantPath, 0o644);
  expect(await readOpenCodeLogin(dir)).toEqual({});

  const nativePath = opencodeNativeAuthPath();
  expect(nativePath).toBe(join(xdgData, 'opencode', 'auth.json'));
  await mkdir(join(xdgData, 'opencode'), { recursive: true, mode: 0o700 });
  await writeFile(nativePath, JSON.stringify({ opencode: { type: 'api', key: 'native-key-1' } }), { mode: 0o600 });
  expect(await readOpenCodeLogin(dir)).toEqual({ opencode: { type: 'api', key: 'native-key-1' } });
  expect(await readOpenCodeEffectiveVersion(dir)).toBe(openCodeApiKeyVersion('native-key-1'));

  await rm(grantPath);
  await writeFile(grantPath, JSON.stringify({ provider: { opencode: { options: { apiKey: 'free-key-2' } } } }), { mode: 0o600 });
  expect(await readOpenCodeLogin(dir)).toEqual({ opencode: { type: 'api', key: 'free-key-2' } });
  expect(await readOpenCodeEffectiveVersion(dir)).toBe(openCodeApiKeyVersion('free-key-2'));

  if (process.getuid?.() !== 0) {
    await chmod(grantPath, 0o200);
    expect(await readOpenCodeLogin(dir)).toEqual({ opencode: { type: 'api', key: 'native-key-1' } });
    expect(await readOpenCodeEffectiveVersion(dir)).toBe(openCodeApiKeyVersion('native-key-1'));
    await chmod(nativePath, 0o640);
    expect(await readOpenCodeLogin(dir)).toEqual({});
    expect(await readOpenCodeEffectiveVersion(dir)).toBeUndefined();
  }
});

it('keeps Windows ACP termination bound to the child handle without calling process.kill on exited PIDs', async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
  try {
    const child = Object.assign(new EventEmitter(), {
      pid: 987654,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess & EventEmitter;
    const acp = await openAcpClient('mock-acp', [], {
      source: 'opencode',
      cwd: process.cwd(),
      env: {},
      signal: AbortSignal.timeout(5000),
      spawnChild: () => child,
    });
    const pending = acp.request('initialize', { protocolVersion: 1 });
    child.emit('close', 1);
    await expect(pending).rejects.toThrow('ACP closed before completing the request');
    expect(processKillSpy).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  }
});

it('Reproduction arcadr-opencode-amnesia: replays >200 KB multi-turn history via 0o600 file and rewrites active historical tool names to grunt_<alias>', async () => {
  const dir = await makeTemp('grunt-opencode-replay-large-');
  const hugeContent = 'x'.repeat(220_000);
  const request = {
    model: 'opencode',
    cwd: dir,
    stream: false,
    tools: [
      { type: 'function' as const, function: { name: 'bash', parameters: { type: 'object' } } },
      { type: 'function' as const, function: { name: 'read-file', parameters: { type: 'object' } } }
    ],
    messages: [
      { role: 'user' as const, content: `Context dump: ${hugeContent}` },
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'call_hist_1', type: 'function' as const, function: { name: 'bash', arguments: '{"cmd":"ls"}' } },
          { id: 'call_hist_2', type: 'function' as const, function: { name: 'read-file', arguments: '{"path":"a.ts"}' } },
          { id: 'call_hist_3', type: 'function' as const, function: { name: 'legacy_removed_tool', arguments: '{}' } }
        ]
      },
      { role: 'tool' as const, tool_call_id: 'call_hist_1', content: 'README.md' },
      { role: 'tool' as const, tool_call_id: 'call_hist_2', content: 'export const ok = true;' },
      { role: 'tool' as const, tool_call_id: 'call_hist_3', content: 'old result' },
      { role: 'assistant' as const, content: 'Earlier summary' },
      { role: 'user' as const, content: 'sure' }
    ]
  };

  const marker = await stageOpenCodeConversation(request, 'sure', dir, {
    url: 'http://127.0.0.1:0/mcp',
    headers: { Authorization: 'Bearer test' },
    tools: ['bash', 'grunt_alias_1'],
    toolAliases: new Map([['bash', 'bash'], ['read-file', 'grunt_alias_1']]),
    timeoutMs: 1000,
    completedToolTurns: () => 0,
    expectedTool: () => undefined,
    liveness: () => undefined,
    recordUsage: () => {}
  });
  expect(marker).toBeTruthy();

  const stagedPath = join(dir, OPENCODE_CONVERSATION_FILE);
  const stagedJson = JSON.parse(await readFile(stagedPath, 'utf8')) as {
    marker: string;
    messages: Array<{ role: string; content: string; tool_calls?: Array<{ id: string; function: { name: string } }>; tool_call_id?: string }>;
  };
  expect(stagedJson.marker).toBe(marker);
  expect(stagedJson.messages[0]?.content).toContain(hugeContent);
  expect(stagedJson.messages[1]?.tool_calls?.map(call => call.function.name)).toEqual([
    'grunt_bash',
    'grunt_grunt_alias_1',
    'legacy_removed_tool'
  ]);
  expect(stagedJson.messages[2]?.tool_call_id).toBe(stagedJson.messages[1]?.tool_calls?.[0]?.id);

  // Also verify single-turn requests do not write a conversation file.
  const singleDir = await makeTemp('grunt-opencode-single-');
  const singleMarker = await stageOpenCodeConversation({
    model: 'opencode',
    cwd: singleDir,
    stream: false,
    tools: [],
    messages: [{ role: 'user', content: 'hello' }]
  }, 'hello', singleDir);
  expect(singleMarker).toBeUndefined();
  await expect(access(join(singleDir, OPENCODE_CONVERSATION_FILE))).rejects.toThrow();

  // Verify plugin expands >200 KB staged history on stream_options retry AND on subsequent turns in the same session.
  const sentBodies: Array<Record<string, unknown>> = [];
  const reports: string[] = [];
  let attempt = 0;
  const plugin = await createOpenCodeRuntimePlugin({
    directory: dir,
    report: line => reports.push(line),
    fetcher: (async (_input, init) => {
      attempt++;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sentBodies.push(body);
      if (attempt === 1) {
        return Response.json({ error: { message: 'Unknown field: stream_options' } }, { status: 400 });
      }
      return Response.json({ choices: [{ message: { content: 'replayed ok' } }] }, { status: 200 });
    }) as typeof fetch
  });
  const cfg: { provider: { opencode: { options?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } } } } = {
    provider: { opencode: {} }
  };
  plugin.config(cfg);
  const wrappedFetch = cfg.provider.opencode.options!.fetch!;

  const res1 = await wrappedFetch('https://opencode.ai/zen/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash-free',
      stream: true,
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: [{ type: 'text', text: marker }] }
      ]
    })
  });
  expect(res1.status).toBe(200);
  await res1.json();

  // Both initial attempt (with stream_options) and stream_options fallback retry must carry the full replayed history.
  expect(sentBodies).toHaveLength(2);
  for (const body of sentBodies) {
    const msgs = body.messages as Array<{ role: string; content: string }>;
    expect(msgs[0]).toEqual({ role: 'system', content: 'system prompt' });
    expect(msgs).toHaveLength(8);
    expect(msgs[1]?.content).toContain(hugeContent);
    expect(msgs[7]).toEqual({ role: 'user', content: 'sure' });
  }

  // Subsequent turn after grunt_* tool execution must still expand the bootstrap marker.
  plugin['tool.execute.after']({ tool: 'grunt_bash' });
  const res2 = await wrappedFetch('https://opencode.ai/zen/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({
      model: 'deepseek-v4.1-flash-free',
      stream: false,
      messages: [
        { role: 'user', content: marker },
        { role: 'assistant', content: 'running' }
      ]
    })
  });
  expect(res2.status).toBe(200);
  await res2.json();
  expect((sentBodies[2]?.messages as unknown[])).toHaveLength(8);
  expect(reports.filter(line => line.includes('HISTORY_REPLAY_FAILED'))).toEqual([]);
});

it('expands OpenCode conversation markers across OpenAI Chat, Anthropic Messages, and Responses wire formats and fails fast on miss', async () => {
  const conversation = {
    marker: 'marker-uuid-1234',
    messages: [
      { role: 'user' as const, content: 'Inspect repo' },
      {
        role: 'assistant' as const,
        content: 'Checking',
        tool_calls: [
          { id: 'g00000001', type: 'function' as const, function: { name: 'grunt_read', arguments: '{"path":"a.ts"}' } },
          { id: 'g00000002', type: 'function' as const, function: { name: 'grunt_bash', arguments: '{"cmd":"ls"}' } }
        ]
      },
      { role: 'tool' as const, tool_call_id: 'g00000001', content: 'file-a' },
      { role: 'tool' as const, tool_call_id: 'g00000002', content: 'dir-list' },
      { role: 'user' as const, content: 'sure' }
    ]
  };

  // 1. Anthropic /messages: tool_calls -> tool_use, parallel tools + trailing user merged into one user message.
  const anthropicBody: Record<string, unknown> = {
    model: 'claude-sonnet',
    messages: [{ role: 'user', content: [{ type: 'text', text: conversation.marker }] }]
  };
  expect(expandOpenCodeConversation('https://opencode.ai/zen/v1/messages', anthropicBody, conversation)).toBe(true);
  expect(anthropicBody.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'Inspect repo' }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Checking' },
        { type: 'tool_use', id: 'g00000001', name: 'grunt_read', input: { path: 'a.ts' } },
        { type: 'tool_use', id: 'g00000002', name: 'grunt_bash', input: { cmd: 'ls' } }
      ]
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'g00000001', content: 'file-a' },
        { type: 'tool_result', tool_use_id: 'g00000002', content: 'dir-list' },
        { type: 'text', text: 'sure' }
      ]
    }
  ]);

  // 2. OpenAI /responses: input items with function_call and function_call_output.
  const responsesBody: Record<string, unknown> = {
    model: 'gpt-5',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: conversation.marker }] }]
  };
  expect(expandOpenCodeConversation('https://opencode.ai/zen/v1/responses', responsesBody, conversation)).toBe(true);
  expect(responsesBody.input).toEqual([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect repo' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking' }] },
    { type: 'function_call', call_id: 'g00000001', name: 'grunt_read', arguments: '{"path":"a.ts"}' },
    { type: 'function_call', call_id: 'g00000002', name: 'grunt_bash', arguments: '{"cmd":"ls"}' },
    { type: 'function_call_output', call_id: 'g00000001', output: 'file-a' },
    { type: 'function_call_output', call_id: 'g00000002', output: 'dir-list' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'sure' }] }
  ]);

  // 3. Fail-fast when staged marker is missing from outgoing request body (never silently send raw UUID).
  const dir = await makeTemp('grunt-opencode-replay-miss-');
  await writeFile(join(dir, OPENCODE_CONVERSATION_FILE), JSON.stringify(conversation), { mode: 0o600 });
  const reports: string[] = [];
  const fetcher = vi.fn(async () => Response.json({ ok: true }));
  const plugin = await createOpenCodeRuntimePlugin({
    directory: dir,
    report: line => reports.push(line),
    fetcher: fetcher as unknown as typeof fetch
  });
  const cfg: { provider: { opencode: { options?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } } } } = {
    provider: { opencode: {} }
  };
  plugin.config(cfg);
  await expect(cfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'different prompt' }] })
  })).rejects.toThrow(/history replay/);
  expect(fetcher).not.toHaveBeenCalled();
  expect(reports).toContain('GRUNT_ACP_HISTORY_REPLAY_FAILED');
  expect(acpDiagnosticError('opencode', 'GRUNT_ACP_HISTORY_REPLAY_FAILED')).toMatchObject({
    code: 'upstream',
    message: 'opencode failed to replay conversation history'
  });
});

it('Reproduction arcadr-opencode-amnesia: emits GRUNT_ACP_NATIVE_ACTION when native-tool denial is unrecovered or no grunt_* tools exist, while allowing grunt_* recovery', async () => {
  // 1. No grunt_* tools registered -> immediate GRUNT_ACP_NATIVE_ACTION and no continuation allowed.
  const noToolReports: string[] = [];
  const noToolFetch = vi.fn(async () => Response.json({ choices: [{ message: { content: 'ok' } }] }));
  const noToolPlugin = await createOpenCodeRuntimePlugin({
    writeReady: false,
    hasGruntTools: false,
    report: line => noToolReports.push(line),
    fetcher: noToolFetch as unknown as typeof fetch
  });
  const noToolCfg: { provider: { opencode: { options?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } } } } = {
    provider: { opencode: {} }
  };
  noToolPlugin.config(noToolCfg);
  await noToolCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  expect(() => noToolPlugin['tool.execute.before']({ tool: 'read' }))
    .toThrow('Native tool "read" is disabled in this session.');
  expect(noToolReports).toContain('GRUNT_ACP_NATIVE_ACTION read');
  await expect(noToolCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' }))
    .rejects.toThrow('OpenCode retry stopped');

  // 2. grunt_* tools registered, model tries native tool, continues in plain text without calling grunt_* -> idle emits GRUNT_ACP_NATIVE_ACTION.
  const unrecoveredReports: string[] = [];
  const unrecoveredPlugin = await createOpenCodeRuntimePlugin({
    writeReady: false,
    hasGruntTools: true,
    report: line => unrecoveredReports.push(line),
    fetcher: (async () => Response.json({ choices: [{ message: { content: 'my lookups were declined' } }] })) as typeof fetch
  });
  const unrecoveredCfg: { provider: { opencode: { options?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } } } } = {
    provider: { opencode: {} }
  };
  unrecoveredPlugin.config(unrecoveredCfg);
  await unrecoveredCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  expect(() => unrecoveredPlugin['tool.execute.before']({ tool: 'bash' }))
    .toThrow('Native tool "bash" is disabled in this session. Call the matching grunt_* tool instead.');
  expect(unrecoveredReports.filter(line => line.startsWith('GRUNT_ACP_NATIVE_ACTION'))).toEqual([]);
  await unrecoveredCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  unrecoveredPlugin.event({ event: { type: 'session.status', properties: { status: { type: 'idle' } } } });
  expect(unrecoveredReports.filter(line => line.startsWith('GRUNT_ACP_NATIVE_ACTION'))).toEqual(['GRUNT_ACP_NATIVE_ACTION bash']);

  // 3. grunt_* tools registered, model tries native tool, continues and switches to grunt_bash -> idle does NOT emit GRUNT_ACP_NATIVE_ACTION.
  const recoveredReports: string[] = [];
  const recoveredPlugin = await createOpenCodeRuntimePlugin({
    writeReady: false,
    hasGruntTools: true,
    report: line => recoveredReports.push(line),
    fetcher: (async () => Response.json({ choices: [{ message: { content: 'recovered' } }] })) as typeof fetch
  });
  const recoveredCfg: { provider: { opencode: { options?: { fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } } } } = {
    provider: { opencode: {} }
  };
  recoveredPlugin.config(recoveredCfg);
  await recoveredCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  expect(() => recoveredPlugin['tool.execute.before']({ tool: 'bash' }))
    .toThrow('Native tool "bash" is disabled in this session. Call the matching grunt_* tool instead.');
  await recoveredCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  expect(() => recoveredPlugin['tool.execute.before']({ tool: 'grunt_bash' })).not.toThrow();
  recoveredPlugin['tool.execute.after']({ tool: 'grunt_bash' });
  await recoveredCfg.provider.opencode.options!.fetch!('https://opencode.ai/zen/v1/chat/completions', { method: 'POST', body: '{}' });
  recoveredPlugin.event({ event: { type: 'session.status', properties: { status: { type: 'idle' } } } });
  expect(recoveredReports.filter(line => line.startsWith('GRUNT_ACP_NATIVE_ACTION'))).toEqual([]);
});

it('Reproduction arcadr-opencode-amnesia: strips pre-denial ACP text, fails on unrecovered native-action stderr, and stages marker + GRUNT_OPENCODE_HAS_TOOLS end-to-end', async () => {
  const configDir = await makeTemp('grunt-opencode-e2e-');
  const scriptDir = await makeTemp('grunt-opencode-e2e-bin-');
  const scriptPath = join(scriptDir, 'mock-opencode.cjs');

  await writeFile(scriptPath, `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const mode = process.env.TEST_MODE;
let mcpServer;
rl.on('line', async line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
  } else if (msg.method === 'session/new') {
    mcpServer = msg.params.mcpServers[0];
    fs.writeFileSync(path.join(msg.params.cwd, ${JSON.stringify(OPENCODE_RUNTIME_READY_FILE)}), '');
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's_e2e' } }));
  } else if (msg.method === 'session/set_config_option') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  } else if (msg.method === 'session/prompt') {
    const promptText = msg.params.prompt[0].text;
    const convPath = path.join(process.cwd(), ${JSON.stringify(OPENCODE_CONVERSATION_FILE)});
    const conv = fs.existsSync(convPath) ? JSON.parse(fs.readFileSync(convPath, 'utf8')) : null;
    fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ promptText, hasTools: process.env.GRUNT_OPENCODE_HAS_TOOLS, conv }));
    if (mode === 'unrecovered-denial') {
      // Simulate pre-denial text + native tool denial + stitched prose + idle GRUNT_ACP_NATIVE_ACTION right as end_turn emits.
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me check the repo.' } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'tool_call', kind: 'execute' } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'My lookups were declined.' } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
      setTimeout(() => console.error('GRUNT_ACP_NATIVE_ACTION bash'), 5);
      return;
    }
    if (mode === 'recovered-tool') {
      // Simulate pre-denial text, native tool_call, then real grunt_* tool recovery, then clean final text.
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Pre-denial prose that must not leak.' } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'tool_call', kind: 'execute' } } }));
      const response = await fetch(mcpServer.url, {
        method: 'POST',
        headers: { ...Object.fromEntries(mcpServer.headers.map(({ name, value }) => [name, value])), Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lookup', arguments: { query: 'x' } } })
      });
      const toolOut = (await response.json()).result.content[0].text;
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'tool_call_update', kind: 'other' } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's_e2e', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Clean answer: ' + toolOut } } } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }));
    }
  }
});
`, { mode: 0o700 });

  const installed = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === 'opencode');
  if (!isDeclarativeAppAdapter(installed)) throw new Error('Missing OpenCode app migration');

  let testMode = 'unrecovered-denial';
  let captureFile = join(scriptDir, 'capture-1.json');

  vi.spyOn(sandbox, 'readAppState').mockResolvedValue({
    version: 1,
    binaryRelPath: 'opencode',
    installedAt: '2026-12-06T00:00:00Z',
    installerFingerprint: sandbox.installerFingerprint(installed.declarativeApp.installer),
  });
  vi.spyOn(sandbox, 'resolveInstalledBinary').mockResolvedValue(scriptPath);
  vi.spyOn(sandbox, 'requireSandboxBackend').mockResolvedValue({ kind: 'sandbox-exec', binary: '/usr/bin/sandbox-exec' });
  vi.spyOn(sandbox, 'collectHostRuntimeMounts').mockResolvedValue({ mounts: [], nodeBin: process.execPath });
  vi.spyOn(sandbox, 'registerAppTransport').mockReturnValue(() => {});
  vi.spyOn(sandbox, 'spawnSandboxed').mockImplementation(async (_program, _args, spec) =>
    spawn(process.execPath, [scriptPath], {
      cwd: spec.workDir,
      env: { ...process.env, ...spec.env, TEST_MODE: testMode, CAPTURE_FILE: captureFile },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true
    })
  );
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    opencode: {
      models: {
        'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', cost: { input: 0, output: 0 }, limit: { context: 200000 } }
      }
    }
  })));

  const source = openCodeApp(configDir, () => ['deepseek-v4.1-flash-free']);
  const tools = [{ type: 'function' as const, function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];
  try {
    // 1. Unrecovered native-tool denial must fail with SourceError('refused') instead of returning stitched prose as 200 OK.
    await expect(source.complete({
      model: 'opencode',
      cwd: configDir,
      stream: false,
      tools: [],
      messages: [
        { role: 'user', content: 'Remember secret alpha-99' },
        { role: 'assistant', content: 'Noted.' },
        { role: 'user', content: 'sure' }
      ]
    }, AbortSignal.timeout(5000))).rejects.toMatchObject({
      code: 'refused',
      message: 'opencode attempted an unexpected native action (bash)'
    });
    const cap1 = JSON.parse(await readFile(captureFile, 'utf8')) as { promptText: string; hasTools?: string; conv: { marker: string; messages: unknown[] } };
    expect(cap1.hasTools).toBe('0');
    expect(cap1.conv.marker).toBe(cap1.promptText);
    expect(cap1.conv.messages).toHaveLength(3);

    // 2. Recovered tool turn must stage tool-rewritten conversation, set GRUNT_OPENCODE_HAS_TOOLS=1, and strip pre-denial text from final reply.
    testMode = 'recovered-tool';
    captureFile = join(scriptDir, 'capture-2.json');
    const firstTurn = await source.complete({
      model: 'opencode',
      cwd: configDir,
      stream: false,
      tools,
      messages: [
        { role: 'user', content: 'Check x' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"query":"old"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'old-result' },
        { role: 'assistant', content: 'Got old-result.' },
        { role: 'user', content: 'now check again' }
      ]
    }, AbortSignal.timeout(5000));
    expect(firstTurn.finishReason).toBe('tool_calls');
    const [call] = firstTurn.calls!;
    expect(call?.function.name).toBe('lookup');

    const cap2 = JSON.parse(await readFile(captureFile, 'utf8')) as {
      promptText: string;
      hasTools?: string;
      conv: { marker: string; messages: Array<{ role: string; tool_calls?: Array<{ function: { name: string } }> }> };
    };
    expect(cap2.hasTools).toBe('1');
    expect(cap2.conv.marker).toBe(cap2.promptText);
    expect(cap2.conv.messages[1]?.tool_calls?.[0]?.function.name).toBe('grunt_lookup');

    const secondTurn = await source.complete({
      model: 'opencode',
      cwd: configDir,
      stream: false,
      tools,
      messages: [
        { role: 'user', content: 'Check x' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"query":"old"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'old-result' },
        { role: 'assistant', content: 'Got old-result.' },
        { role: 'user', content: 'now check again' },
        { role: 'assistant', content: '', tool_calls: [call!] },
        { role: 'tool', tool_call_id: call!.id, content: 'fresh-42' }
      ]
    }, AbortSignal.timeout(5000));
    expect(secondTurn.text).toBe('Clean answer: fresh-42');
    expect(secondTurn.text).not.toContain('Pre-denial prose');
  } finally {
    await source.close();
  }
});
