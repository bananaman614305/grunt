import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry, DECLARATIVE_APP_INSTALL, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { DeclarativeAppAdapter } from '../registry.js';
import { parseAcpUsage } from './acp-client.js';
import { createLocalApp } from './api.js';
import * as sandbox from './app-sandbox.js';
import { declarativeAppDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApp, setupDeclarativeApp } from './declarative-app.js';
import { DiagnosticsStore } from './diagnostics.js';
import { openCodeApp, openCodeRuntimePlugin } from './opencode-app.js';
import { Sources } from './source.js';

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
  expect(migrated).toMatchObject({
    id: legacy.id, weight: legacy.weight, install: 'declarative:app',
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
});

it('emits GRUNT_ACP_USAGE from openCodeRuntimePlugin across SSE, JSON, Responses, Anthropic, and step-finish fallback without double-emitting', async () => {
  const dir = await makeTemp('grunt-opencode-plugin-');
  const pluginPath = join(dir, 'grunt-opencode-runtime.mjs');
  const driverPath = join(dir, 'driver.mjs');
  await writeFile(pluginPath, openCodeRuntimePlugin, { mode: 0o600 });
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

it('Reproduction meter-gap-1: meters OpenCode ACP tool turns and text turns into DiagnosticsStore without unknownInput', async () => {
  const backend = await sandbox.detectSandboxBackend();
  if (!backend || backend.kind !== 'bwrap') return;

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

  const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend });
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
