import { historicalAdapter } from './fixtures/declarative-transport.js';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as FsPromises from 'node:fs/promises';
import type * as FreebuffClient from './freebuff-client.js';

const rmHook = vi.hoisted(() => ({
  current: undefined as ((target: unknown, run: () => Promise<void>) => Promise<void>) | undefined
}));

vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof FsPromises>();
  return {
    ...actual,
    rm: (target: Parameters<typeof actual.rm>[0], options?: Parameters<typeof actual.rm>[1]) =>
      rmHook.current ? rmHook.current(target, () => actual.rm(target, options)) : actual.rm(target, options)
  };
});

// Launching the patched Freebuff bundle needs no real Freebuff binary in these tests.
vi.mock('./freebuff-client.js', async original => ({
  ...await original<typeof FreebuffClient>(),
  prepareFreebuffClient: async () => ({ bundle: '/sandbox/pkg/patched-freebuff.js' })
}));
import { bundledRegistry, DECLARATIVE_APP_INSTALL, isDeclarativeAppAdapter, validateRegistry } from '../registry.js';
import type { DeclarativeAppAdapter, DeclarativeAppAuth, DeclarativeAppConfig, DeclarativeAppTransport } from '../registry.js';
import { createLocalApp } from './api.js';
import { RegistrySync } from './registry.js';
import { appSandboxPaths, cleanAppSandbox, collectHostRuntimeMounts, detectSandboxBackend, installerFingerprint, prepareAppDirectories, readAppHomeOutput, readAppState, withAppLock, writeAppState } from './app-sandbox.js';
import type { SandboxBackend } from './app-sandbox.js';
import { withCliToolChoice } from './cli-tool-choice.js';
import { declarativeAppDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApp, isDeclarativeAppBackedOff, setupDeclarativeApp } from './declarative-app.js';
import type { DeclarativeAppSignupSquire } from './declarative-app.js';
import { freebuffRuntimeHook, usesFreebuffClientRoute } from './declarative-app-freebuff.js';
import { HERMES_FREE_MODEL, hermesRuntimeHook, restoreHermesWorkingDirectory, usesHermesNousRoute } from './declarative-app-hermes.js';
import { loopbackHttpOrigin, LocalHttpApp } from './declarative-app-http.js';
import { classifyLivePersistedJsonScreen, PtyMcpAppTransport } from './declarative-app-pty.js';
import { augmentAdapter, replaysHistory, runtimeMcpProxyOptions } from './declarative-app-runtime-hooks.js';
import { classifyCliError, McpSessionManager } from './declarative-app-session.js';
import { DiagnosticsStore } from './diagnostics.js';
import { openSandboxPane } from './multiplexer.js';
import { withAvailabilityFailureCapture } from './provider-error.js';
import { SourceError } from './source-contract.js';
import { canReplay, Sources } from './source.js';
import { openCodeAcpStderr } from './opencode-app.js';

// Runtime hooks add Hermes's MCP extra before the installed fingerprint is recorded.
const runtimeFingerprint = (installer: DeclarativeAppAdapter['declarativeApp']['installer']) =>
  installerFingerprint(installer.type === 'uv' && installer.package === 'hermes-agent' ? { ...installer, package: 'hermes-agent[mcp]' } : installer);

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  rmHook.current = undefined;
  vi.restoreAllMocks();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function packCliTarGz(name: string, script: string): Promise<Buffer> {
  const src = await makeTemp('grunt-cli-pack-');
  await writeFile(join(src, name), script, { mode: 0o755 });
  const out = join(src, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', out, '-C', src, name]);
  return readFile(out);
}

const bwrap = await detectSandboxBackend();
const realBwrap = bwrap?.kind === 'bwrap' ? bwrap : undefined;
const realSeatbelt = bwrap?.kind === 'sandbox-exec' ? bwrap : undefined;
// Real sandbox tests launch bwrap or Seatbelt plus nested Node processes. Under the
// 4-worker suite that takes far longer than Vitest's 5s default.
const SANDBOX_TEST_TIMEOUT_MS = 30_000;
let hasTmux = false;
try { execFileSync('tmux', ['-V']); hasTmux = true; } catch { /* No tmux on this host. */ }

async function setupTransport(transport: DeclarativeAppTransport, script: string, backend: SandboxBackend, timeoutMs: number | null = 5000,
  login?: { auth: DeclarativeAppAuth; squire(paths: ReturnType<typeof appSandboxPaths>): DeclarativeAppSignupSquire },
  tools: Pick<DeclarativeAppConfig, 'mcpToolProxy'> = {},
  timing: { silenceMs?: number; terminalTimeoutMs?: number } = {}) {
  const directory = await makeTemp('grunt-declarative-transport-');
  const binary = 'fixture';
  const id = 'phase-two-fixture';
  const adapter: DeclarativeAppAdapter = {
    id, kind: 'model', tier: 'experimental', weight: 0.2, modalities: ['text'], model: 'fixture-model',
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference', installer: {
        type: 'archive', urls: {
          'linux-x64': 'https://example.com/fixture.tar.gz', 'linux-arm64': 'https://example.com/fixture.tar.gz',
          'darwin-x64': 'https://example.com/fixture.tar.gz', 'darwin-arm64': 'https://example.com/fixture.tar.gz'
        }, bin: binary
      }, auth: login?.auth ?? { type: 'none' }, transport, ...(timeoutMs === null ? {} : { timeoutMs }), ...tools,
      disclosure: 'Offline transport fixture', policyVersion: '2026-12-03', policyUrl: 'https://example.com/privacy'
    }
  };
  const archive = await packCliTarGz(binary, script);
  await recordDataSharingConsent(directory, [id], [declarativeAppDataSharingPolicy(adapter)]);
  const paths = appSandboxPaths(id, directory);
  await setupDeclarativeApp(adapter, { directory, backend, squire: login?.squire(paths) ?? {}, notify() {}, background: false, fetcher: async () => new Response(archive) });
  const source = new DeclarativeApp(id, {
    directory, adapter: () => adapter, backend,
    ...(timing.terminalTimeoutMs === undefined ? {} : { terminalTimeoutMs: timing.terminalTimeoutMs })
  });
  const app = createLocalApp(new Sources([source], undefined, new Set(), timing.silenceMs), { cwd: directory });
  const chat = (content: string, options: Record<string, unknown> = {}) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: id, messages: [{ role: 'user', content }], ...options })
  });
  const complete = (content: string) => source.complete({
    model: id, messages: [{ role: 'user', content }], cwd: directory, tools: [], stream: false
  }, AbortSignal.timeout(10000));
  return { source, app, chat, complete, directory, paths, adapter };
}

it.skipIf(!realBwrap || !hasTmux).each([
  'delayed save', 'delayed status', 'missing save', 'stale prompt', 'competing URLs', 'explicit URL pattern'
])('pairs and serves chat over HTTP with %s', async scenario => {
  const signup = vi.fn(async (_id: string, _url: string) => {});
  const setup = setupTransport({
    type: 'pty-tui', args: [], readyPattern: '^>', promptPattern: '^>', settleMs: 100,
    output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
  }, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const state = name => path.join(process.env.HOME, name);
const login = process.argv[2] === 'login';
const scenario = ${JSON.stringify(scenario)};
if (process.argv[2] === 'status') process.exit(fs.existsSync(state('login-done')) ? 0 : 1);
let ready = false;
process.stdin.setRawMode(true);
if (login) {
  if (scenario === 'stale prompt') {
    console.log('Confirmation:');
    for (let i = 0; i < 60; i++) console.log('Starting');
  }
  if (scenario === 'competing URLs' || scenario === 'explicit URL pattern') {
    console.log('Help: https://login.example/old-pair');
  }
  console.log('Open https://other.example/pair or https://login.example/pair');
  const interval = setInterval(() => {
    if (!fs.existsSync(state('browser-done'))) return;
    clearInterval(interval);
    setTimeout(() => {
      ready = true;
      console.log('Confirmation:');
    }, scenario === 'stale prompt' ? 400 : 0);
  }, 20);
} else {
  if (!fs.existsSync(state('login-done'))) process.exit(1);
  process.stdout.write('\\x1b[?2004h>\\n');
}
let input = '';
process.stdin.on('data', chunk => {
  input += chunk;
  if (!input.includes('\\r')) return;
  input = input.replaceAll('\\x1b[200~', '').replaceAll('\\x1b[201~', '').trim();
  if (login) {
    if (!ready || input !== 'confirm') process.exit(1);
    const save = () => {
      fs.writeFileSync(state('login-done'), '1');
    };
    if (scenario === 'missing save') {
      console.log('Connected');
    } else if (scenario === 'delayed save' || scenario === 'delayed status') {
      console.log('Connected');
      setTimeout(() => { save(); process.exit(0); }, 400);
    } else {
      save();
      console.log('Connected');
      process.exit(0);
    }
    return;
  }
  process.stdout.write('ANSWER: ' + input + '\\n>\\n');
});
`, realBwrap!, 5000, {
    auth: {
      type: 'terminal', command: ['login'], stepTimeoutMs: scenario === 'missing save' ? 1000 : 2000,
      ...(scenario === 'delayed status' ? { statusArgs: ['status'] } : { authFile: 'login-done' }),
      browser: {
        allowedOrigins: ['https://login.example'],
        ...(scenario === 'explicit URL pattern' ? { urlPattern: '^https://login[.]example/pair$' } : {})
      },
      steps: [
        { waitFor: scenario === 'explicit URL pattern' ? '^Open ' : '^Open https://other[.]example/pair or https://login[.]example/pair$', openBrowser: true },
        { waitFor: '^Confirmation:', type: { text: 'confirm' } },
        { waitFor: '^Connected$' }
      ]
    },
    squire: ({ home }) => ({
      signup: async (id, url) => {
        await signup(id, url);
        await writeFile(join(home, 'browser-done'), '1');
      }
    })
  });
  if (scenario === 'missing save') {
    await expect(setup).rejects.toThrow('login completed but status check still reports signed out');
    return;
  }
  const { source, chat } = await setup;
  try {
    expect(signup.mock.calls).toEqual([['phase-two-fixture', 'https://login.example/pair']]);
    const response = await chat('signed in');
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.choices[0].message.content).toBe('signed in');
    const tools = [{ type: 'function', function: { name: 'lookup_color', parameters: {
      type: 'object', properties: { color: { type: 'string' } }, required: ['color']
    } } }];
    const tool = await chat('Call lookup_color with azure', { tools });
    expect((await tool.json()).error).toMatchObject({ code: 'refused' });
  } finally {
    await source.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

const httpFixture = `#!/usr/bin/env node
const { createServer } = require('node:http');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const [port, host] = process.argv.slice(2);
const id = randomUUID();
const agents = existsSync('AGENTS.md') ? readFileSync('AGENTS.md', 'utf8') : null;
let turn = 0;
const server = createServer(async (req, res) => {
  if (req.url === '/health') { res.writeHead(204).end(); return; }
  let raw = '';
  for await (const part of req) raw += part;
  const body = JSON.parse(raw);
  const prompt = body.messages.at(-1).content;
  if (prompt === 'inspect project rules') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({model:body.model,choices:[{message:{content:JSON.stringify({agents, messages:body.messages})},finish_reason:'stop'}]}));
    return;
  }
  if (prompt === 'policy refusal') {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { refusal: 'Refused' } }] }) + '\\n\\n');
    return;
  }
  if (prompt === 'access denial') {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'access_denied' } }));
    return;
  }
  if (prompt === 'hang') return;
  if (prompt === 'crash') process.exit(1);
  if (prompt === 'invalid status') {
    res.socket.end('HTTP/1.1 700 Invalid\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n');
    return;
  }
  if (prompt === 'open a wildcard port') {
    const extra = createServer((req, res) => res.end('sandbox only'));
    await new Promise(resolve => extra.listen(0, '0.0.0.0', resolve));
    writeFileSync(process.env.HOME + '/fixture-extra', String(extra.address().port));
  }
  if (prompt === 'test egress') {
    const request = require('node:http').request(process.env.HTTP_PROXY, {
      method: 'CONNECT', path: '127.0.0.1:443'
    });
    await new Promise((resolve, reject) => {
      request.on('connect', (response, socket) => {
        socket.destroy();
        if (response.statusCode === 403) resolve();
        else reject(new Error('The proxy allowed a private address'));
      });
      request.on('error', reject);
      request.end();
    });
  }
  if (prompt === 'redirect') { res.writeHead(307, {Location: '/never'}).end(); return; }
  turn++;
  if (body.stream) {
    const name = body.tools[0].function.name;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [delta, finish_reason] of [
      [{tool_calls:[{index:0,id:'call_fixture',type:'function',function:{name,arguments:'{"query":'}}]}, null],
      [{tool_calls:[{index:0,function:{arguments:'"fixture"}'}}]}, null],
      [{}, 'tool_calls']
    ]) res.write('data: '+JSON.stringify({model:body.model,choices:[{index:0,delta,finish_reason}]})+'\\n\\n');
    res.end('data: [DONE]\\n\\n');
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({model:body.model,choices:[{message:{content:id + ':' + turn + ':' + prompt},finish_reason:'stop'}]}));
});
server.listen(Number(port), host, () => {
  const origin = 'http://127.0.0.1:' + server.address().port;
  writeFileSync(process.env.HOME + '/fixture-origin', origin);
  if (host === '0.0.0.0') setTimeout(() => console.log('Listening at ' + origin), 600);
  else console.log('Listening at ' + origin);
});
`;
const localHttp = {
  type: 'local-http', args: ['{{port}}', '127.0.0.1'], apiPath: '/v1/chat/completions', healthPath: '/health',
  urlPattern: 'Listening at (http://[^\\s]+)', startupTimeoutMs: 15000, idleTimeoutMs: 5000
} satisfies DeclarativeAppTransport;

it.each([
  'http://0.0.0.0:8080', 'http://192.168.1.1:8080', 'http://localhost:8080', 'http://127.0.0.2:8080',
  'https://127.0.0.1:8080', 'http://[::]:8080', 'http://127.0.0.1:65536',
  'http://user@127.0.0.1:8080', 'http://127.0.0.1:8080/path', 'http://127.0.0.1'
])('refuses a non-loopback HTTP origin: %s', origin => {
  expect(loopbackHttpOrigin(origin)).toBeUndefined();
});

it.skipIf(!realBwrap)('Reproduction hermes-fingerprint-1: upgrades once for concurrent completions and preserves login', async () => {
  const directory = await makeTemp('grunt-hermes-upgrade-');
  const id = 'hermes';
  const installer = { type: 'uv', package: 'hermes-agent', bin: id, version: '0.19.0' } as const;
  const adapter: DeclarativeAppAdapter = {
    id, kind: 'model', tier: 'experimental', weight: 0.2, modalities: ['text'], install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference', installer, transport: localHttp,
      auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://example.com'], authFile: 'login-marker' },
      disclosure: 'Offline upgrade fixture', policyUrl: 'https://example.com/privacy', policyVersion: 'fixture'
    }
  };
  const paths = await prepareAppDirectories(id, directory);
  const oldState = {
    version: 1 as const, installedAt: new Date().toISOString(), binaryRelPath: 'old-cli',
    installerFingerprint: JSON.stringify(installer)
  };
  const marker = join(paths.home, 'login-marker');
  const calls = join(directory, 'installs');
  // Count actual uv launches on the host, then use real bwrap for every sandbox operation.
  const wrapper = join(directory, 'sandbox-wrapper');
  await writeFile(wrapper, `#!/bin/sh
for arg do
  if [ "$arg" = 'hermes-agent[mcp]==0.19.0' ]; then echo install >> '${calls}'; fi
done
exec '${realBwrap!.binary}' "$@"
`, { mode: 0o755 });
  const uv = join(directory, 'uv');
  await writeFile(uv, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  vi.stubEnv('PATH', directory + ':' + process.env.PATH);
  const source = new DeclarativeApp(id, { directory, adapter: () => adapter, backend: { kind: 'bwrap', binary: wrapper } });
  const complete = () => source.complete({
    model: id, cwd: directory, messages: [{ role: 'user', content: 'hello' }], tools: [], stream: false
  }, AbortSignal.timeout(10000));
  try {
    await expect(complete()).rejects.toMatchObject({ code: 'not_installed' });
    await writeAppState(id, oldState, directory);
    await mkdir(paths.pkg, { mode: 0o700 });
    await writeFile(join(paths.pkg, oldState.binaryRelPath), 'old package', { mode: 0o755 });
    expect(await source.available()).toBe(false);
    await writeFile(marker, 'signed in');
    vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '1');
    await expect(complete()).rejects.toMatchObject({ code: 'refused' });
    vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '0');
    expect(await source.available()).toBe(true);
    await expect(readFile(calls)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(complete()).rejects.toMatchObject({ code: 'not_installed' });
    expect(await readFile(join(paths.pkg, oldState.binaryRelPath), 'utf8')).toBe('old package');
    expect(await readFile(marker, 'utf8')).toBe('signed in');
    expect(await readAppState(id, directory)).toEqual(oldState);
    expect((await readdir(paths.appsRoot)).some(name => name.startsWith('.staging-'))).toBe(false);
    expect(await readFile(calls, 'utf8')).toBe('install\n');

    await writeFile(uv, `#!/bin/sh
set -eu
mkdir -p "$UV_TOOL_BIN_DIR"
cat > "$UV_TOOL_BIN_DIR/hermes" <<'FIXTURE'
${httpFixture}
FIXTURE
`);
    const replies = await Promise.all([complete(), complete()]);
    for (const reply of replies) expect(reply.text).toMatch(/:hello$/);
    expect(await readFile(calls, 'utf8')).toBe('install\ninstall\n');
    expect(await readAppState(id, directory)).toMatchObject({
      installerFingerprint: JSON.stringify({ ...installer, package: 'hermes-agent[mcp]' })
    });
    expect(await readFile(marker, 'utf8')).toBe('signed in');
  } finally {
    vi.unstubAllEnvs();
    await source.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap).each([false, true])('respects cleanup during a pending upgrade (on-demand install: %s)', async optIn => {
  const script = '#!/bin/sh\necho fixture-reply\n';
  const { adapter, directory, paths } = await setupTransport({
    type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' }
  }, script, realBwrap!);
  const state = (await readAppState(adapter.id, directory))!;
  await writeAppState(adapter.id, { ...state, installerFingerprint: 'previous' }, directory);
  const archive = await packCliTarGz('fixture', script);
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(archive));
  const installOnDemand = vi.fn(async () => optIn);
  const source = new DeclarativeApp(adapter.id, {
    directory, adapter: () => adapter, backend: realBwrap!, installOnDemand,
    prepare: async entry => {
      // Completion has read the old state. Finish cleanup before allowing installation to proceed.
      expect(await cleanAppSandbox(entry.id, directory)).toBe(true);
      return entry;
    }
  });
  try {
    const completion = source.complete({
      model: adapter.id, cwd: directory, messages: [{ role: 'user', content: 'hello' }], tools: [], stream: false
    }, AbortSignal.timeout(10000));
    if (optIn) {
      await expect(completion).resolves.toMatchObject({ text: 'fixture-reply' });
      expect(fetcher).toHaveBeenCalledTimes(1);
    } else {
      await expect(completion).rejects.toMatchObject({ code: 'not_installed' });
      expect(fetcher).not.toHaveBeenCalled();
      await expect(readdir(paths.root)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readAppState(adapter.id, directory)).toBeUndefined();
    }
    expect(installOnDemand).toHaveBeenCalledTimes(1);
  } finally {
    await source.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap).each(['fresh', 'upgraded'])('launches the admitted secondary model through automatic chat (%s registry)', async cache => {
  const { adapter, directory, source } = await setupTransport({
    type: 'oneshot-exec', args: ['{{model}}', '{{prompt}}'], promptInput: 'arg', output: { format: 'plain' }
  }, '#!/usr/bin/env node\nconsole.log(process.argv[2])\n', realBwrap!);
  await source.close();
  const models = ['qoder-auto', 'deepseek-v4.1-flash-free'];
  delete adapter.model;
  const published = new Date(Date.parse(bundledRegistry.published) + 1000).toISOString();
  const feed = validateRegistry({ ...bundledRegistry, published, adapters: [{ ...adapter, models }] });
  if (cache === 'upgraded') {
    const old = structuredClone(feed);
    old.adapters[0]!.model = models[0]!;
    await writeFile(join(directory, 'registry.json'), JSON.stringify({ registry: old, feed: 10, etag: '"same"' }), { mode: 0o600 });
  }
  const sync = new RegistrySync({ directory, fetcher: async (_, init) =>
    new Headers(init?.headers).has('if-none-match') ? new Response(null, { status: 304 }) : Response.json(feed) });
  if (cache === 'upgraded') expect(sync.current.adapters[0]?.model).toBe(models[0]);
  await sync.sync();
  const registry = () => sync.current;
  const provider = new DeclarativeApp(adapter.id, { directory, registry, backend: realBwrap! });
  const pool = new Sources([provider], { registry });
  try {
    const app = createLocalApp(pool, { cwd: directory });
    const status = await (await app.request('http://127.0.0.1:8788/v1/status')).json();
    expect(status.sources[0].admission.score).toBeGreaterThan(0);
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hello' }] })
    });
    expect(response.status).toBe(200);
    expect((await response.json()).choices[0].message.content).toBe(models[1]);
    expect(new RegistrySync({ directory }).current.adapters[0]).not.toHaveProperty('model');
  } finally { await pool.close(); await sync.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('serves JSON and native SSE function calls through Grunt, reuses the HTTP app, and tears it down', async () => {
  const { source, chat, complete, paths, directory, adapter } = await setupTransport(localHttp, httpFixture, realBwrap!, 5000);
  const origin = () => readFile(join(paths.home, 'fixture-origin'), 'utf8');
  async function down(address: string) {
    await expect.poll(async () => fetch(address + '/health', { signal: AbortSignal.timeout(200) }).then(() => true, () => false)).toBe(false);
  }
  try {
    const response = await chat('first');
    expect(response.status).toBe(200);
    const first = (await response.json()).choices[0].message.content as string;
    expect(first).toMatch(/:1:first$/);
    const streamed = await chat('native tool', {
      stream: true, tools: [{ type: 'function', function: { name: 'lookup', parameters: {
        type: 'object', required: ['query'], properties: { query: { type: 'string' } }
      } } }]
    });
    expect(streamed.status).toBe(200);
    const sse = await streamed.text();
    expect(sse).toContain('call_fixture');
    expect(sse).toContain('lookup');
    expect(sse).toContain('data: [DONE]');
    expect((await complete('third')).text).toBe(first.replace(':1:first', ':3:third'));
    // The idle shutdown removes the app workspace once localHttp.idleTimeoutMs passes.
    await expect.poll(() => readdir(paths.tmp), { timeout: localHttp.idleTimeoutMs * 3 }).toEqual([]);
    expect((await complete('after idle')).text).toMatch(/:1:after idle$/);

    const beforeCrash = await origin();
    await expect(complete('crash')).rejects.toMatchObject({ code: 'upstream' });
    await down(beforeCrash);
    expect((await complete('after crash')).text).toMatch(/:1:after crash$/);
    const beforeHang = await origin();
    await expect(complete('hang')).rejects.toMatchObject({ code: 'timeout' });
    await down(beforeHang);
    expect((await complete('after timeout')).text).toMatch(/:1:after timeout$/);

    const beforeClean = await origin();
    await cleanAppSandbox(adapter.id, directory, { adapter });
    await down(beforeClean);
    await expect(complete('after clean')).rejects.toMatchObject({ code: 'not_installed' });
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('stops on native SSE refusal and falls back on an HTTP access denial', async () => {
  const { source, directory } = await setupTransport(localHttp, httpFixture, realBwrap!);
  const backup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'backup reply' })) };
  const complete = vi.spyOn(source, 'complete');
  const pool = new Sources([source, backup]);
  const run = (content: string) => pool.complete({
    model: 'grunt', cwd: directory, messages: [{ role: 'user', content }], tools: [], stream: false
  }, AbortSignal.timeout(15000));
  try {
    await expect(run('policy refusal')).rejects.toMatchObject({ code: 'refused', replay: 'unsafe' });
    expect(backup.complete).not.toHaveBeenCalled();
    await expect(run('access denial')).resolves.toMatchObject({ text: 'backup reply' });
    expect(backup.complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls.map(([request]) => request.messages[0]?.content)).toEqual(['policy refusal', 'access denial']);
  } finally { await pool.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('starts a fresh HTTP app for each set of project rules and discards that workspace', async () => {
  const { source, chat, paths } = await setupTransport(localHttp, httpFixture, realBwrap!);
  const run = async (rules?: string) => {
    const user = { role: 'user', content: 'inspect project rules' };
    const messages = rules === undefined ? [user] : [
      { role: 'user', content: `# AGENTS.md instructions for /project\n\n<INSTRUCTIONS>\n${rules}\n</INSTRUCTIONS>` }, user
    ];
    const response = await chat(user.content, { messages });
    expect(response.status).toBe(200);
    expect(JSON.parse((await response.json()).choices[0].message.content)).toEqual({ agents: rules ?? null, messages: [user] });
  };
  try {
    await run();
    await run('  First rule.\n');
    expect(await readdir(paths.tmp)).toEqual([]);
    await run('Second rule.');
    expect(await readdir(paths.tmp)).toEqual([]);
    await run();
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('rejects a wildcard listener even when the sandbox app announces a loopback address', async () => {
  const { source, complete, paths } = await setupTransport({ ...localHttp, args: ['0', '0.0.0.0'] }, httpFixture, realBwrap!);
  try {
    const refused = complete('never sent').catch(error => error);
    const file = join(paths.home, 'fixture-origin');
    await expect.poll(() => readFile(file, 'utf8').catch(() => '')).toMatch(/^http:/);
    // The fixture answers /health with 204; the host must not reach it.
    expect((await fromHost((await readFile(file, 'utf8')) + '/health'))?.status).not.toBe(204);
    expect(await refused).toMatchObject({ code: 'refused' });
    expect(await readdir(paths.tmp)).toEqual([]);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('contains other wildcard listeners opened during a warm turn and rejects further dispatch', async () => {
  const { source, complete, paths } = await setupTransport({ ...localHttp, idleTimeoutMs: 30000 }, httpFixture, realBwrap!);
  try {
    await expect(complete('initial turn')).resolves.toMatchObject({ text: expect.stringContaining(':1:initial turn') });
    await expect(complete('open a wildcard port')).resolves.toMatchObject({ text: expect.stringContaining(':2:open a wildcard port') });
    const port = await readFile(join(paths.home, 'fixture-extra'), 'utf8');
    expect((await fromHost(`http://127.0.0.1:${port}/`))?.body).not.toBe('sandbox only');
    await expect(complete('must be refused')).rejects.toMatchObject({ code: 'refused' });
    await expect(complete('new isolated process')).resolves.toMatchObject({ text: expect.stringContaining(':1:new isolated process') });
    await expect(complete('test egress')).resolves.toMatchObject({ text: expect.stringContaining(':2:test egress') });
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('keeps Grunt responsive after an invalid HTTP status and starts a fresh server', async () => {
  const { source, complete, chat } = await setupTransport(localHttp, httpFixture, realBwrap!);
  try {
    await expect(complete('invalid status')).rejects.toMatchObject({ code: 'upstream', message: expect.stringContaining('invalid status') });
    const response = await chat('recovered');
    expect(response.status).toBe(200);
    expect((await response.json()).choices[0].message.content).toMatch(/:1:recovered$/);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realSeatbelt)('denies wildcard API binds under Seatbelt before the socket opens', async () => {
  const { source, complete, paths } = await setupTransport({ ...localHttp, args: ['0', '0.0.0.0'] }, httpFixture, realSeatbelt!);
  try {
    await expect(complete('never sent')).rejects.toMatchObject({ code: 'upstream' });
    await expect(readFile(join(paths.home, 'fixture-origin'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('stops the warm HTTP listener at source shutdown', async () => {
  const { urlPattern: _pattern, ...fixedPort } = localHttp;
  const { source, complete, paths } = await setupTransport({ ...fixedPort, portPattern: 'Listening at http://127[.]0[.]0[.]1:([0-9]+)' }, httpFixture, realBwrap!);
  try {
    await expect(complete('before shutdown')).resolves.toMatchObject({ text: expect.stringContaining('before shutdown') });
    const origin = await readFile(join(paths.home, 'fixture-origin'), 'utf8');
    await source.close();
    await expect(fetch(origin + '/health', { signal: AbortSignal.timeout(500) })).rejects.toThrow();
    expect(await readdir(paths.tmp)).toEqual([]);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux)('answers a multiline Grunt request using the sandboxed offline persisted JSON TUI', async () => {
  const fixture = await readFile(new URL('./fixtures/fake-freebuff.cjs', import.meta.url), 'utf8');
  const { source, chat, paths } = await setupTransport({
    type: 'pty-tui', args: ['--cwd', 'fixture-work', '--continue', 'fixture-chat'], settleMs: 100,
    output: {
      type: 'persisted-json', path: '.config/manicode/projects/fixture-work/chats/fixture-chat/chat-messages.json',
      textPath: 'last.blocks.0.content'
    }
  }, fixture, realBwrap!);
  try {
    const response = await chat('first line\nsecond line');
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.choices[0].message.content).toBe('first line\nsecond line');
    const rejected = await chat('first line\r\nsecond line');
    expect((await rejected.json()).error).toMatchObject({ code: 'refused', message: expect.stringContaining('unchanged') });
    const next = await chat('follow-up');
    expect((await next.json()).choices[0].message.content).toBe('follow-up');
    expect(await readdir(paths.tmp)).toEqual([]);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

const freebuffOutput = {
  type: 'persisted-json', path: '.config/manicode/projects/*/chats/*/chat-messages.json',
  textPath: 'last.blocks.last.content', completePath: 'last.isComplete'
} as const;

it.skipIf(!realBwrap || !hasTmux)('answers a terminal prompt, reads the newest wildcard output and waits for its completion flag', async () => {
  const fixture = await readFile(new URL('./fixtures/fake-freebuff.cjs', import.meta.url), 'utf8');
  const { source, complete } = await setupTransport({
    type: 'pty-tui', args: [], settleMs: 100, answers: [{ match: 'Enter: take over', send: '' }], output: freebuffOutput
  }, fixture, realBwrap!, 3000);
  try {
    expect((await complete('first')).text).toBe('first');
    expect((await complete('second')).text).toBe('second');
    expect((await complete('TAKEOVER')).text).toBe('TAKEOVER');
    // The TUI keeps redrawing past the deadline, so only the flag can end this reply.
    expect((await complete('STREAMED')).text).toBe('final answer');
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux)('serves plain chat only and sends the CLI only user text', async () => {
  const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004hREADY\\n> ');
let input = '';
process.stdin.on('data', part => {
  input += part;
  const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
  if (!match) return;
  input = '';
  fs.appendFileSync(process.env.HOME + '/prompts.log', match[1] + '\\n');
  process.stdout.write('\\nANSWER: ' + match[1] + '\\n> ');
});
`;
  const { source, chat, complete, paths } = await setupTransport({
    type: 'pty-tui', args: [], readyPattern: 'READY', promptPattern: '^>', settleMs: 100,
    submit: 'bracketed-paste', output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
  }, fixture, realBwrap!);
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }];
  try {
    expect(source.supportsFunctionTools).toBe(false);
    expect((await complete('hello')).text).toBe('hello');
    // The router has no tool-capable route, so the request fails without reaching the CLI.
    // The error status depends on the host's route state (503 locally, 424 in CI).
    const refused = await chat('Call lookup', { tools });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await refused.json())).not.toContain('tool_calls');
    // Tool history without current tool definitions is refused before the CLI starts.
    await expect(source.complete({ model: 'local', cwd: '/', stream: false, tools: [], messages: [
      { role: 'user', content: 'look it up' }, { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'found' }
    ] }, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'refused' });
    expect(await readFile(join(paths.home, 'prompts.log'), 'utf8')).toBe('hello\n');

    // A multi-turn request sends the caller's latest user text and nothing else.
    const conversation = [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'first' },
      { role: 'assistant', content: 'one' }, { role: 'user', content: 'second' }];
    const turn = { model: 'local', cwd: '/', stream: false, tools: [] };
    await source.complete({ ...turn, messages: conversation }, AbortSignal.timeout(5000));
    // On a switch the router hands over the caller's original task text.
    await source.complete({ ...turn, messages: conversation, handoffPrompt: 'first' }, AbortSignal.timeout(5000));
    const prompts = (await readFile(join(paths.home, 'prompts.log'), 'utf8')).split('\n');
    expect(prompts.slice(1, 3)).toEqual(['second', 'first']);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

const mcpConfigFile = { mcpToolProxy: { type: 'config-file', path: '.agents/mcp.json' } } satisfies Pick<DeclarativeAppConfig, 'mcpToolProxy'>;
const foreignConfig = JSON.stringify({ mcpServers: { mine: { command: 'my-server' } } });
const staleConfig = JSON.stringify({ mcpServers: { grunt: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer ' + 'a'.repeat(64) } } } });
// What the host gets from a URL, or undefined when nothing answers. The sandbox's port number can belong to an
// unrelated host server under parallel load, so callers check that the reply is not the sandbox fixture's.
const fromHost = (url: string) => fetch(url, { signal: AbortSignal.timeout(300) })
  .then(async response => ({ status: response.status, body: await response.text() }), () => undefined);
const settledWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);

// Runs one MCP tool session next to plain runs on the same config-file app.
async function checkMcpConfigFile(source: DeclarativeApp, complete: (content: string) => Promise<{ text: string }>, paths: ReturnType<typeof appSandboxPaths>,
  plain: { visible: (prompt: string) => string; waits: boolean }) {
  const config = join(paths.home, '.agents/mcp.json');
  await mkdir(join(paths.home, '.agents'), { recursive: true, mode: 0o700 });
  const request = { model: 'local', cwd: '/', stream: false, sessionId: 'mcp-fixture', messages: [{ role: 'user', content: 'MCP' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }] };
  const resume = (paused: Awaited<ReturnType<DeclarativeApp['complete']>>, signal = AbortSignal.timeout(5000)) => source.complete({ ...request, messages: [...request.messages,
    { role: 'assistant', content: '', tool_calls: paused.calls }, { role: 'tool', tool_call_id: paused.calls![0]!.id, content: 'contents of a' }] }, signal);
  const leftovers = async () => readdir(paths.tmp);
  // Tearing down an interrupted session's sandbox and terminal can take several seconds on a loaded runner.
  const CLEANUP_POLL = { timeout: 15_000, interval: 50 };
  expect(source.supportsFunctionTools).toBe(true);

  // A config file in the app home, in any shape, is never touched: Grunt's file lives in the session's work directory.
  for (const [index, existing] of [foreignConfig, staleConfig].entries()) {
    await writeFile(config, existing, { mode: 0o600 });
    const paused = await source.complete(request, AbortSignal.timeout(5000));
    expect(paused.calls?.map(call => [call.function.name, JSON.parse(call.function.arguments)])).toEqual([['read', { path: 'a.txt' }]]);
    expect(await readFile(config, 'utf8')).toBe(existing);
    expect((await resume(paused)).text).toBe('tool said contents of a');
    expect((await complete(`plain ${index}`)).text).toBe(plain.visible(`plain ${index}`));
    expect(await readFile(config, 'utf8')).toBe(existing);
    await rm(config);
  }

  // An interrupted session leaves no config in the app home and no work directory behind.
  const interrupted = await source.complete(request, AbortSignal.timeout(5000));
  await expect(resume(interrupted, AbortSignal.abort())).rejects.toThrow();
  await expect.poll(leftovers, CLEANUP_POLL).toEqual([]);
  await expect(readFile(config, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await complete('after interruption')).text).toBe('after interruption');

  // Plain runs never see the session's config. A terminal app waits for the session; a one-shot app runs beside it.
  const paused = await source.complete(request, AbortSignal.timeout(5000));
  const overlapping = complete('plain three');
  expect(await settledWithin(overlapping, 800)).toBe(!plain.waits);
  expect((await resume(paused)).text).toBe('tool said contents of a');
  expect((await overlapping).text).toBe('plain three');
  await expect(readFile(config, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  await expect.poll(leftovers, CLEANUP_POLL).toEqual([]);
}

it.skipIf(!realBwrap || !hasTmux)('hands TUI tool calls to the client through an MCP config file in the work directory', async () => {
  const fixture = await readFile(new URL('./fixtures/fake-freebuff.cjs', import.meta.url), 'utf8');
  const { source, complete, paths } = await setupTransport({ type: 'pty-tui', args: [], settleMs: 100, output: freebuffOutput },
    fixture, realBwrap!, 5000, undefined, mcpConfigFile);
  try {
    await checkMcpConfigFile(source, complete, paths, { visible: prompt => prompt, waits: true });
  } finally { await source.close(); }
}, 60_000);

const oneshotMcpFixture = `#!/usr/bin/env node
const fs = require('node:fs');
const config = '.agents/mcp.json';
// With file input the argument is the prompt file in the work directory.
const prompt = process.argv[2].endsWith('/prompt.txt') ? fs.readFileSync(process.argv[2], 'utf8') : process.argv[2];
(async () => {
  if (prompt !== 'MCP') { console.log((fs.existsSync(config) ? 'config visible: ' : '') + prompt); return; }
  const { url, headers } = JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers.grunt;
  const rpc = async (method, params) => (await (await fetch(url, { method: 'POST',
    headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  const { tools } = await rpc('tools/list', {});
  // Replace a home file atomically and add a new one, as CLIs do with their own state.
  const agents = process.env.HOME + '/.agents';
  if (fs.existsSync(agents + '/skill.md')) {
    console.log('sibling: ' + fs.readFileSync(agents + '/skill.md', 'utf8'));
    fs.writeFileSync(agents + '/skill.md.tmp', 'replaced');
    fs.renameSync(agents + '/skill.md.tmp', agents + '/skill.md');
    fs.writeFileSync(agents + '/new.md', 'created');
  }
  console.log('tool said ' + (await rpc('tools/call', { name: tools[0].name, arguments: { path: 'a.txt' } })).content[0].text);
})().catch(() => process.exit(1));
`;

it.skipIf(!realBwrap)('hands one-shot tool calls to the client through an MCP config file that plain runs never see', async () => {
  const fixture = oneshotMcpFixture;  const { source, complete, paths } = await setupTransport({ type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
    fixture, realBwrap!, 5000, undefined, mcpConfigFile);
  try {
    await checkMcpConfigFile(source, complete, paths, { visible: prompt => prompt, waits: false });
  } finally { await source.close(); }
}, 60_000);

it.skipIf(!realBwrap)('runs a one-shot app with file input and MCP tools, with the prompt file beside the config', async () => {
  const { source, complete } = await setupTransport({ type: 'oneshot-exec', args: ['{{promptFile}}'], promptInput: 'file', output: { format: 'plain' } },
    oneshotMcpFixture, realBwrap!, 5000, undefined, mcpConfigFile);
  const request = { model: 'local', cwd: '/', stream: false, sessionId: 'mcp-file-input', messages: [{ role: 'user', content: 'MCP' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }] };
  try {
    expect((await complete('plain via file')).text).toBe('plain via file');
    const paused = await source.complete(request, AbortSignal.timeout(5000));
    expect((await source.complete({ ...request, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: paused.calls },
      { role: 'tool', tool_call_id: paused.calls![0]!.id, content: 'ok' }] }, AbortSignal.timeout(5000))).text).toBe('tool said ok');
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap)('keeps the MCP config in the work directory, so home writes during a session persist', async () => {
  const { source, paths } = await setupTransport({ type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
    oneshotMcpFixture, realBwrap!, 5000, undefined, mcpConfigFile);
  const request = { model: 'local', cwd: '/', stream: false, sessionId: 'mcp-home', messages: [{ role: 'user', content: 'MCP' }],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }] };
  try {
    await mkdir(join(paths.home, '.agents'), { mode: 0o700 });
    await writeFile(join(paths.home, '.agents/skill.md'), 'sibling text');
    const paused = await source.complete(request, AbortSignal.timeout(5000));
    const text = (await source.complete({ ...request, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: paused.calls },
      { role: 'tool', tool_call_id: paused.calls![0]!.id, content: 'ok' }] }, AbortSignal.timeout(5000))).text;
    expect(text).toBe('sibling: sibling text\ntool said ok');
    // The atomic replacement and the new file are on the host after the session; no config was added there.
    expect(await readFile(join(paths.home, '.agents/skill.md'), 'utf8')).toBe('replaced');
    expect(await readFile(join(paths.home, '.agents/new.md'), 'utf8')).toBe('created');
    expect((await readdir(join(paths.home, '.agents'))).sort()).toEqual(['new.md', 'skill.md']);
  } finally { await source.close(); }
}, 30000);

it.skipIf(!realBwrap || !hasTmux)('returns a policy refusal saved by the CLI at once and never falls back to another route', async () => {
  const fixture = await readFile(new URL('./fixtures/fake-freebuff.cjs', import.meta.url), 'utf8');
  const { source } = await setupTransport({
    type: 'pty-tui', args: [], settleMs: 100, output: { ...freebuffOutput, errorPath: 'last.userError' },
    errors: { refused: 'usage policy' }
  }, fixture, realBwrap!, 20000);
  const next = { id: 'next-route', supportsFunctionTools: true, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'fallback' })) };
  try {
    // A refusal record may also carry completed text; the saved error still wins.
    for (const prompt of ['REFUSE', 'REFUSE_WITH_TEXT', 'UNSUPPORTED_CLIENT']) {
      const started = performance.now();
      const failure = await new Sources([source, next]).complete({ model: 'grunt', cwd: '/', stream: false, tools: [],
        messages: [{ role: 'user', content: prompt }] }, AbortSignal.timeout(15000)).catch(error => error);
      expect(failure, prompt).toMatchObject({ code: 'refused', replay: 'unsafe' });
      expect(canReplay(failure)).toBe(false);
      expect(next.complete).not.toHaveBeenCalled();
      // The saved report ends the turn well before the 20s request deadline.
      expect(performance.now() - started).toBeLessThan(10000);
    }
  } finally { await source.close(); }
}, 30000);

it.skipIf(!realBwrap || !hasTmux)('reads the settled screen, classifies terminal errors, and cleans up a hung TUI', async () => {
  const fixture = `#!/usr/bin/env node
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004hREADY\\n> ');
let input = '';
process.stdin.on('data', part => {
  input += part;
  const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
  if (!match) return;
  if (match[1] === 'hung') return;
  if (match[1] === 'limited') { process.stdout.write('\\nNo free hours\\n> '); return; }
  if (match[1] === 'sign in') { process.stdout.write('\\nSession expired\\n> '); return; }
  if (match[1] === 'paused reply') {
    process.stdout.write('\\nANSWER: quota is\\n> paused reply');
    setTimeout(() => process.stdout.write('\\x1b[1A\\r\\x1b[2KANSWER: quota is tracked per account\\n\\r\\x1b[2K> '), 450);
    return;
  }
  process.stdout.write('\\n\\x1b[32mANSWER: ' + match[1] + '\\x1b[0m\\n> ');
});
`;
  const { source, chat, complete, paths } = await setupTransport({
    type: 'pty-tui', args: [], readyPattern: 'READY', promptPattern: '^>', settleMs: 100,
    submit: 'bracketed-paste', output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' },
    errors: { quota: 'No free hours|quota', loggedOut: 'Session expired' }
  }, fixture, realBwrap!, 1300);
  try {
    const response = await chat('screen answer');
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.choices[0].message.content).toBe('screen answer');
    const resumed = await chat('paused reply');
    expect(resumed.status).toBe(200);
    expect((await resumed.json()).choices[0].message.content).toBe('quota is tracked per account');
    await expect(complete('limited')).rejects.toMatchObject({ code: 'quota' });
    await expect(complete('sign in')).rejects.toMatchObject({ code: 'logged_out' });
    await expect(complete('hung')).rejects.toMatchObject({ code: 'timeout' });
    expect(await readdir(paths.tmp)).toEqual([]);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux).each([
  { name: 'reports the request cwd in a boxed TUI without exposing its host files', tools: {}, withTools: false, client: true },
  // Text-only Freebuff requests launch the stock app, which keeps the cwd note.
  { name: 'reports the request cwd to text-only Freebuff', tools: { mcpToolProxy: { type: 'freebuff-client' as const } }, withTools: false, client: true },
  // The patched Freebuff bundle reads AGENTS.md as project context, so it gets no staged cwd note.
  { name: 'keeps the patched Freebuff bundle in the neutral sandbox', tools: { mcpToolProxy: { type: 'freebuff-client' as const } }, withTools: true, client: false }
])('$name', async ({ tools, withTools, client }) => {
  const rule = '─'.repeat(50);
  const fixture = `#!/usr/bin/env node
process.stdin.setRawMode(true);
const rule = ${JSON.stringify(rule)};
const drawPrompt = () => process.stdout.write(rule + '\\n❯ \\r\\r\\n' + rule.slice(0, -1) + '\\r─\\r\\r\\n');
process.stdout.write('\\x1b[?2004hHermes Agent\\n');
drawPrompt();
let input = '';
process.stdin.on('data', part => {
  input += part;
  const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
  if (!match) return;
  input = '';
  process.stdout.write('\\nWorking...\\n');
  setTimeout(() => {
    const fs = require('node:fs');
    const context = fs.existsSync('AGENTS.md') ? fs.readFileSync('AGENTS.md', 'utf8').split('\\n')[0] : '';
    const reply = JSON.stringify([match[1].trim(), process.cwd(), process.env.PWD, process.env.TMPDIR,
      context, fs.existsSync('host-only.txt'), fs.existsSync('/sandbox/work'), process.argv.slice(2)]);
    process.stdout.write('╭─ ⚕ Hermes ' + '─'.repeat(30) + '╮\\n    ' + reply + '\\n╰' + '─'.repeat(42) + '╯\\n');
    drawPrompt();
  }, 150);
});
`;
  const { source, chat, paths } = await setupTransport({
    type: 'pty-tui', args: [], readyPattern: 'Hermes Agent', promptPattern: '^❯\\s*$', settleMs: 100,
    submit: 'bracketed-paste',
    output: { type: 'screen-idle', textPattern: '^╭─ ⚕ Hermes ─+╮\\s*\\n([\\s\\S]+)\\n╰─{40,}╯\\s*$' }
  }, fixture, realBwrap!, 5000, undefined, tools);
  try {
    const parent = await makeTemp('grunt-cli-cwd-');
    const cwd = join(parent, 'terminal repository');
    await mkdir(cwd);
    await writeFile(join(cwd, 'host-only.txt'), 'private');
    const read = { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
    const response = await chat('const double = x => x * 2;', { cwd, ...(withTools ? { tools: [read] } : {}) });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(JSON.parse(body.choices[0].message.content)).toEqual(client
      ? ['const double = x => x * 2;', cwd, cwd, cwd, `Request working directory: ${JSON.stringify(cwd)}`, false, false, []]
      : ['const double = x => x * 2;', '/sandbox/work', '/sandbox/work', '/sandbox/work', '', false, true, ['/sandbox/pkg/patched-freebuff.js']]);
    expect(await readdir(paths.tmp)).toEqual([]);
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it('replaces the native Hermes system cwd when it cannot mount the workspace at the request path', async () => {
  const sandbox = '/sandbox/work';
  const request = '/usr/local/project';
  const nativeCwd = `Current working directory: ${sandbox}`;
  const messages = [
    { role: 'system', content: `Native system text\n${nativeCwd}\nOther native text` },
    { role: 'user', content: nativeCwd },
    { role: 'tool', content: sandbox }
  ];
  const signal = AbortSignal.timeout(5000);
  const upstream = vi.fn<typeof fetch>(async (_url, init) => {
    expect(JSON.parse(String(init?.body)).messages).toEqual([
      { role: 'system', content: `Native system text\nCurrent working directory: ${request}\nOther native text` },
      ...messages.slice(1)
    ]);
    return Response.json({ ok: true });
  });
  const status = await withCliToolChoice({
    upstreamBase: 'https://example.test/v1', label: 'Hermes', model: 'fixture', toolNames: [],
    expectedTool: () => undefined, wireName: name => name, rewriteMessages: restoreHermesWorkingDirectory(sandbox, request)
  }, signal, async url => {
    const response = await fetch(`${url}/chat/completions`, {
      method: 'POST', body: JSON.stringify({ model: 'fixture', messages }), signal
    });
    return response.status;
  }, upstream);
  expect(status).toBe(200);
  expect(upstream).toHaveBeenCalledOnce();
});

it.skipIf(!realBwrap || !hasTmux)('reads a screen reply on clean exit when the CLI has no ready prompt', async () => {
  const fixture = `#!/usr/bin/env node
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004hREADY\\n');
let input = '';
process.stdin.on('data', part => {
  input += part;
  if (!/\\x1b\\[201~\\r/.test(input)) return;
  process.stdout.write('\\nANSWER: exit reply\\n', () => process.exit(0));
});
`;
  const { source, chat } = await setupTransport({
    type: 'pty-tui', args: [], readyPattern: 'READY',
    output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$', completion: 'exit' }
  }, fixture, realBwrap!);
  try {
    const response = await chat('finish the turn');
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.choices[0].message.content).toBe('exit reply');
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!hasTmux || process.platform === 'win32')('terminates the pane process group even when a child ignores terminal hangup', async () => {
  const directory = await makeTemp('grunt-pane-group-');
  const probe = createServer(socket => socket.resume());
  let connection: Socket | undefined;
  const state = new AbortController();
  try {
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as { port: number };
    const connect = new Promise<Socket>(resolve => probe.once('connection', resolve));
    const child = `process.on('SIGHUP', () => {}); require('node:net').connect(${port}, '127.0.0.1');`;
    const pane = await openSandboxPane({
      binary: process.execPath, cwd: directory, env: { PATH: process.env.PATH, TERM: 'xterm-256color' },
      // A host process group here models the Seatbelt path without requiring macOS.
      args: ['-e', `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' }); setInterval(() => {}, 1000);`]
    }, state.signal);
    try {
      const childSocket = connection = await connect;
      const stopped = new Promise<void>(resolve => childSocket.once('close', () => resolve()));
      state.abort();
      await pane.close();
      await stopped;
    } finally { await pane.close(); }
  } finally {
    connection?.destroy();
    probe.close();
  }
});

it.skipIf(process.platform === 'win32')('refuses reads through a symlinked app output file or parent directory', async () => {
  const home = await makeTemp('grunt-output-home-');
  const outside = await makeTemp('grunt-output-outside-');
  await writeFile(join(outside, 'result.json'), '{}');
  await symlink(join(outside, 'result.json'), join(home, 'file.json'));
  await symlink(outside, join(home, 'linked'));
  for (const path of ['file.json', 'linked/result.json', '../result.json', join(outside, 'result.json')]) {
    await expect(readAppHomeOutput(home, path, 4096)).rejects.toThrow('Unsafe declarative app output path');
  }
  await expect(readAppHomeOutput(join(home, 'linked'), 'result.json', 4096)).rejects.toThrow('Unsafe declarative app output path');
});

describe('DeclarativeApp end-to-end inside real bwrap', () => {
  it.skipIf(!realBwrap)('supports browser-url auth (via xdg-open), single-login reuse, delegated oneshot-exec continuation, replay safety, and quiet maintenance', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-oneshot-');
    const hostProjectDir = await makeTemp('grunt-secret-project-');
    await writeFile(join(hostProjectDir, '.env'), 'SECRET=should_never_be_mounted\n');

    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const cp = require("node:child_process");',
      'const tokenPath = path.join(process.env.HOME, "auth.json");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "login") {',
      '  cp.spawnSync("xdg-open", ["https://auth.mockcli.example/cli/pair?id=42"], { stdio: "ignore" });',
      '  fs.writeFileSync(tokenPath, JSON.stringify({ ok: true }));',
      '  process.exit(0);',
      '}',
      'if (args[0] === "status") {',
      '  if (fs.existsSync(tokenPath)) { console.log("signed-in"); process.exit(0); }',
      '  console.log("signed-out"); process.exit(1);',
      '}',
      'const pIdx = args.indexOf("-p");',
      'const prompt = pIdx >= 0 ? args[pIdx + 1] : "";',
      'const rIdx = args.indexOf("--resume");',
      'const resume = rIdx >= 0 ? args[rIdx + 1] : null;',
      'if (prompt === "FAIL_AFTER_DISPATCH") { console.error("unexpected crash"); process.exit(1); }',
      'if (prompt === "QUOTA_HIT") { console.error("Daily quota exceeded"); process.exit(1); }',
      `const leakedProject = fs.existsSync(${JSON.stringify(join(hostProjectDir, '.env'))});`,
      'const rules = fs.existsSync("AGENTS.md") ? fs.readFileSync("AGENTS.md", "utf8") : null;',
      'console.log(JSON.stringify({',
      '  session_id: resume || "sess_001",',
      '  reply: { text: `echo:${prompt}|resume:${resume || "none"}|leaked:${leakedProject}|rules:${JSON.stringify(rules)}` }',
      '}));'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('mock-cli', cliScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'mock-oneshot',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      signup: 'https://auth.mockcli.example/login',
      hints: 'Press Authorize.',
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: {
            'linux-x64': 'https://releases.mockcli.example/mock-cli.tar.gz',
            'linux-arm64': 'https://releases.mockcli.example/mock-cli.tar.gz'
          },
          bin: 'mock-cli'
        },
        auth: {
          type: 'browser-url',
          command: ['login'],
          allowedOrigins: ['https://auth.mockcli.example'],
          authFile: 'auth.json',
          statusArgs: ['status'],
          statusMatch: 'signed-in'
        },
        transport: {
          type: 'oneshot-exec',
          args: ['-p', '{{prompt}}'],
          promptInput: 'arg',
          resumeArgs: ['--resume', '{{sessionId}}'],
          output: { format: 'json', textPath: 'reply.text', sessionIdPath: 'session_id' },
          errors: { quota: 'quota exceeded' }
        },
        disclosure: 'Prompts go to Mock Oneshot CLI.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://auth.mockcli.example/privacy',
        name: 'Mock Oneshot'
      }
    };

    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    const signup = vi.fn(async () => {});
    const notices: string[] = [];
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: line => notices.push(line),
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(signup).toHaveBeenCalledTimes(1);
    expect(signup.mock.calls[0]![1]).toBe('https://auth.mockcli.example/cli/pair?id=42');

    // Second setup reuses existing login without opening Squire again
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: line => notices.push(line),
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(signup).toHaveBeenCalledTimes(1);

    const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend });
    expect(source.supportsFunctionTools).toBe(false);
    // Maintenance sends the app a real request, not a sign-in status check.
    expect(source.metadataOnlyMaintenance).toBeUndefined();
    expect(await source.available()).toBe(true);

    // Turn 1: natural user text, host project .env NOT mounted
    const r1 = await source.complete({
      model: adapter.id,
      cwd: hostProjectDir,
      messages: [
        { role: 'user', content: '# AGENTS.md instructions for /project\n\n<INSTRUCTIONS>\nFirst-turn instructions.\n</INSTRUCTIONS>' },
        { role: 'user', content: 'first task' }
      ],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(r1.text).toBe('echo:first task|resume:none|leaked:false|rules:"First-turn instructions."');

    // Turn 2: continues with session_id sess_001
    const r2 = await source.complete({
      model: adapter.id,
      cwd: hostProjectDir,
      messages: [
        { role: 'user', content: 'first task' },
        { role: 'assistant', content: r1.text },
        { role: 'user', content: '# AGENTS.md instructions for /project\n\n<INSTRUCTIONS>\nSecond-turn instructions.\n</INSTRUCTIONS>' },
        { role: 'user', content: 'follow up' }
      ],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(r2.text).toBe('echo:follow up|resume:sess_001|leaked:false|rules:"Second-turn instructions."');

    // Delegated post-dispatch crash is marked replay-unsafe
    try {
      await source.complete({
        model: adapter.id,
        cwd: hostProjectDir,
        messages: [{ role: 'user', content: 'FAIL_AFTER_DISPATCH' }],
        tools: [],
        stream: false
      }, AbortSignal.timeout(15000));
      expect.unreachable('should fail');
    } catch (err) {
      expect(canReplay(err as never)).toBe(false);
    }

    // Quota error classification
    await expect(source.complete({
      model: adapter.id,
      cwd: hostProjectDir,
      messages: [{ role: 'user', content: 'QUOTA_HIT' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000))).rejects.toMatchObject({ code: 'quota' });

    // Maintenance sends one real request: a sign-in check says nothing about whether the app answers.
    const completeSpy = vi.spyOn(source, 'complete');
    const sources = new Sources([source]);
    const check = await sources.check(adapter.id, AbortSignal.timeout(15000));
    expect(check).toMatchObject({ outcome: 'passed', evidence: 'reply' });
    expect(completeSpy).toHaveBeenCalledOnce();

    await source.close();
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.skipIf(!realBwrap).each([false, true])('sends user text and enforces the ACP tool boundary (MCP: %s)', async native => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-acp-');
    const acpScript = [
      '#!/usr/bin/env node',
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'let server, pinned = false;',
      'rl.on("line", async line => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" } } }));',
      '  } else if (msg.method === "session/new") {',
      `    if (msg.params.cwd !== ${JSON.stringify(configDir)} || process.cwd() !== msg.params.cwd) throw new Error("Wrong ACP cwd");`,
      '    server = msg.params.mcpServers[0];',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp_sess_1" } }));',
      '  } else if (msg.method === "session/set_config_option") {',
      '    pinned = msg.params.configId === "model" && msg.params.value === "mock-provider/mock-free";',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));',
      '  } else if (msg.method === "session/prompt") {',
      '    const text = msg.params.prompt[0].text;',
      '    if (text === "QUOTA_HIT") { console.error("free usage limit reached"); return; }',
      '    if (text === "RATE_LIMITED") { console.error("GRUNT_ACP_HTTP_429 7193"); return; }',
      '    if (text === "LOGGED_OUT") { console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "native account missing" } })); return; }',
      '    if (text.includes("TRIGGER_NATIVE_TOOL")) {',
      '      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "tool_call", name: "bash" } } }));',
      '      return;',
      '    }',
      '    let reply = text;',
      '    if (server && text !== "IGNORE_REQUIRED_TOOL") {',
      '      if (!pinned || server.type !== "http") throw new Error("Missing approved model or MCP server");',
      '      await new Promise(resolve => setTimeout(resolve, 1000));',
      '      const response = await fetch(server.url, { method: "POST", headers: { ...Object.fromEntries(server.headers.map(({name,value}) => [name,value])), Accept: "application/json, text/event-stream", "Content-Type": "application/json" },',
      '        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "lookup", arguments: { query: text } } }) });',
      '      reply = (await response.json()).result.content[0].text;',
      '    }',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_sess_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } }));',
      '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));',
      '  }',
      '});'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('mock-acp', acpScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'mock-acp',
      kind: 'model',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      ...(native ? { model: 'mock-free' } : {}),
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: {
            'linux-x64': 'https://releases.mockacp.example/mock-acp.tar.gz',
            'linux-arm64': 'https://releases.mockacp.example/mock-acp.tar.gz'
          },
          bin: 'mock-acp'
        },
        auth: { type: 'none' },
        transport: { type: 'acp', args: ['acp'], ...(native ? { modelProvider: 'mock-provider',
          errors: { quota: 'free usage limit reached', loggedOut: 'native account missing' } } : {}) },
        ...(native ? { mcpToolProxy: 'acp-http' } : {}),
        ...(native ? { timeoutMs: 2600 } : {}),
        disclosure: 'Prompts go to Mock ACP.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://mockacp.example/privacy',
        name: 'Mock ACP'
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
    expect(source.supportsFunctionTools).toBe(native);
    expect(source.inferenceOnly).toBe(true);

    const request = {
      model: 'grunt', cwd: configDir, stream: false,
      messages: [{ role: 'system', content: 'Private system text' }, { role: 'user', content: 'First turn' },
        { role: 'assistant', content: 'First answer' }, { role: 'developer', content: 'Private developer text' },
        { role: 'user', content: '  Latest turn\n' }], tools: []
    };
    await expect(source.complete(request, AbortSignal.timeout(15000))).resolves.toMatchObject({ text: '  Latest turn\n' });
    const toolRequest = { ...request, tools: [{ type: 'function', function: { name: 'lookup' } }] };
    if (native) {
      const first = await source.complete(toolRequest, AbortSignal.timeout(15000));
      expect(first.calls).toEqual([expect.objectContaining({ function: { name: 'lookup', arguments: JSON.stringify({ query: '  Latest turn\n' }) } })]);
      // The time to request the tool and the time to run it exceed the ACP
      // budget together, while each is within its own window.
      await new Promise(resolve => setTimeout(resolve, 2000));
      const resumed = { ...toolRequest, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: first.calls! },
        { role: 'tool', content: 'Client result', tool_call_id: first.calls![0]!.id }] };
      await expect(source.complete(resumed, AbortSignal.timeout(15000))).resolves.toMatchObject({ text: 'Client result', servedModel: 'mock-free' });
      const mixed = { ...toolRequest, tools: [...toolRequest.tools, { type: 'web_search' }] };
      const mixedTurn = await source.complete(mixed, AbortSignal.timeout(15000));
      expect(mixedTurn.calls?.map(call => call.function.name)).toEqual(['lookup']);
      await expect(source.complete({ ...mixed, messages: [...request.messages,
        { role: 'assistant', content: '', tool_calls: mixedTurn.calls! },
        { role: 'tool', content: 'Mixed result', tool_call_id: mixedTurn.calls![0]!.id }] },
      AbortSignal.timeout(15000))).resolves.toMatchObject({ text: 'Mixed result' });
      let now = Date.now();
      const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }), now: () => now });
      const api = createLocalApp(pool, { cwd: configDir });
      const respond = (input: string, toolChoice: unknown, instructions?: string) => api.request('http://127.0.0.1:8788/v1/responses', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: adapter.id, input, instructions, tool_choice: toolChoice,
          tools: [{ type: 'web_search' }, { type: 'function', name: 'lookup', parameters: { type: 'object' } }] }),
      });
      const required = await respond('IGNORE_REQUIRED_TOOL', 'required');
      expect(required.status).toBe(503);
      expect(await required.json()).toMatchObject({ error: { message: expect.stringContaining('did not satisfy tool choice') } });
      const hosted = await respond('IGNORE_REQUIRED_TOOL', { type: 'web_search' });
      expect(hosted.status).toBe(400);
      expect(await hosted.json()).toMatchObject({ error: { type: 'invalid_request_error', message: expect.stringContaining('"web_search"') } });
      const callable = await respond('Lookup this', 'required', 'Generate a session title');
      expect(callable.status).toBe(200);
      expect(await callable.json()).toMatchObject({ output: [{ type: 'function_call', name: 'lookup' }] });
      await expect(source.complete({ ...request, tools: [{ type: 'web_search' }] },
        AbortSignal.timeout(15000))).rejects.toThrow(/"web_search"/);
      for (const [content, code] of [['QUOTA_HIT', 'quota'], ['LOGGED_OUT', 'logged_out']]) {
        await expect(source.complete({ ...request, messages: [{ role: 'user', content: content! }] },
          AbortSignal.timeout(15000))).rejects.toMatchObject({ code });
      }
      const sendText = (input: string) => api.request('http://127.0.0.1:8788/v1/responses', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: adapter.id, input }),
      });
      const complete = vi.spyOn(source, 'complete');
      const limited = await sendText('RATE_LIMITED');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBe('7193');
      expect(await limited.json()).toMatchObject({ error: { code: 'quota' } });
      expect(complete).toHaveBeenCalledOnce();

      now += 7192_000;
      const blocked = await sendText('Still on cooldown');
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBe('1');
      expect(complete).toHaveBeenCalledOnce();

      now += 1000;
      const recovered = await sendText('Cooldown ended');
      expect(recovered.status).toBe(200);
      expect(await recovered.json()).toMatchObject({ output: [{ content: [{ text: 'Cooldown ended' }] }] });
      expect(complete).toHaveBeenCalledTimes(2);
    } else {
      await expect(source.complete(toolRequest, AbortSignal.timeout(15000))).rejects.toMatchObject({ code: 'refused' });
    }

    // Refuses unexpected native tool_call in inference mode
    await expect(source.complete({
      model: 'grunt',
      cwd: configDir,
      messages: [{ role: 'user', content: 'TRIGGER_NATIVE_TOOL' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000))).rejects.toMatchObject({ code: 'refused' });

    await source.close();
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.skipIf(!realBwrap)('records durable signup backoff when browser login fails', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-backoff-');
    const cliScript = '#!/usr/bin/env node\nconsole.log("https://auth.fail.example/go"); process.exit(1);\n';
    const archiveBytes = await packCliTarGz('fail-cli', cliScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'fail-app',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.fail.example/fail-cli.tar.gz', 'linux-arm64': 'https://releases.fail.example/fail-cli.tar.gz' },
          bin: 'fail-cli'
        },
        auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.fail.example'], authFile: 'token.json' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Fail App.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://auth.fail.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('user refused'); } },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow();

    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Subsequent immediate retry is rejected under the lock by durable backoff without launching Squire.
    const secondSignup = vi.fn(async () => {});
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: secondSignup },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow(/backed off/i);
    expect(secondSignup).not.toHaveBeenCalled();
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.skipIf(!realBwrap)('serializes concurrent setup calls so only one login runs and persists backoff before login starts', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-lock-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const cp = require("node:child_process");',
      'const tokenPath = path.join(process.env.HOME, "auth.json");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "login") {',
      '  cp.spawnSync("xdg-open", ["https://auth.lock.example/pair"], { stdio: "ignore" });',
      '  setTimeout(() => { fs.writeFileSync(tokenPath, JSON.stringify({ ok: true })); process.exit(0); }, 150);',
      '} else if (args[0] === "hang") {',
      '  console.log("https://auth.lock.example/hang");',
      '  setInterval(() => {}, 1000);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('lock-cli', cliScript);

    const adapter: DeclarativeAppAdapter = {
      id: 'lock-app',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.lock.example/lock-cli.tar.gz', 'linux-arm64': 'https://releases.lock.example/lock-cli.tar.gz' },
          bin: 'lock-cli'
        },
        auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.lock.example'], authFile: 'auth.json' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Lock App.',
        policyVersion: '2026-11-27',
        policyUrl: 'https://auth.lock.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    // Launch two concurrent setups: only one browser login may run, and backoff must already be
    // persisted on disk while the login is in flight (before squire.signup resolves).
    let backedOffDuringLogin = false;
    const signup = vi.fn(async () => {
      backedOffDuringLogin = await isDeclarativeAppBackedOff(adapter.id, configDir);
    });
    const runSetup = () => setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    await Promise.all([runSetup(), runSetup()]);
    expect(signup).toHaveBeenCalledTimes(1);
    expect(backedOffDuringLogin).toBe(true);
    // Once login succeeds, backoff is cleared under the same lock.
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);

    // Mid-login interruption (abort) leaves durable backoff persisted on disk.
    const abortDir = await makeTemp('grunt-dapp-abort-');
    const hangAdapter: DeclarativeAppAdapter = {
      ...adapter,
      id: 'hang-app',
      declarativeApp: {
        ...adapter.declarativeApp,
        auth: { type: 'browser-url', command: ['hang'], allowedOrigins: ['https://auth.lock.example'], authFile: 'auth.json' }
      }
    };
    await recordDataSharingConsent(abortDir, [hangAdapter.id], [declarativeAppDataSharingPolicy(hangAdapter)]);
    const controller = new AbortController();
    await expect(setupDeclarativeApp(hangAdapter, {
      directory: abortDir,
      signal: controller.signal,
      squire: {
        signup: async () => {
          controller.abort(new Error('interrupted'));
        }
      },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow();
    expect(await isDeclarativeAppBackedOff(hangAdapter.id, abortDir)).toBe(true);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.skipIf(!realBwrap)('preserves the original Squire failure reason instead of masking it with AbortError', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-err-');
    const cliScript = '#!/usr/bin/env node\nconsole.log("https://auth.err.example/go");\nsetInterval(() => {}, 1000);\n';
    const archiveBytes = await packCliTarGz('err-cli', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'err-app',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.err.example/err-cli.tar.gz', 'linux-arm64': 'https://releases.err.example/err-cli.tar.gz' },
          bin: 'err-cli'
        },
        auth: { type: 'browser-url', command: ['login'], allowedOrigins: ['https://auth.err.example'], authFile: 'token.json' },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Prompts go to Err App.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://auth.err.example/privacy',
        name: 'Err CLI'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    let seenGoal = '';
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: {
        signup: async (_service, _url, goal) => {
          seenGoal = goal;
          throw new Error('Blocked by Cloudflare challenge');
        }
      },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow('Blocked by Cloudflare challenge');
    expect(seenGoal).toContain('Err CLI sign-in');
    expect(seenGoal).not.toContain('CLI CLI');
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.skipIf(!realBwrap)('classifies ACP HTTP 403 / pricingUrl errors as refused and supports stdin promptInput with fstat(0).isFile()', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-regress-');
    const acpScript = [
      '#!/usr/bin/env node',
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  if (!line.trim()) return;',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
      '  else if (msg.method === "session/new") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s1" } }));',
      '  else if (msg.method === "session/prompt" && msg.params.prompt[0].text === "policy refusal") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "refusal" } }));',
      '  else if (msg.method === "session/prompt") console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: 500, message: "inference.remoteChat.stream failed (403): {\\"pricingUrl\\":\\"https://paid.example/pricing\\"}" } }));',
      '});'
    ].join('\n') + '\n';
    const acpArchive = await packCliTarGz('paid-acp', acpScript);
    const acpAdapter: DeclarativeAppAdapter = {
      id: 'paid-acp',
      kind: 'model',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.paid.example/paid-acp.tar.gz', 'linux-arm64': 'https://releases.paid.example/paid-acp.tar.gz' },
          bin: 'paid-acp'
        },
        auth: { type: 'none' },
        transport: { type: 'acp', args: [] },
        disclosure: 'Prompts go to Paid ACP.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://paid.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [acpAdapter.id], [declarativeAppDataSharingPolicy(acpAdapter)]);
    await setupDeclarativeApp(acpAdapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: true,
      backend,
      fetcher: async () => new Response(acpArchive, { status: 200 })
    });
    const acpSource = new DeclarativeApp(acpAdapter.id, { directory: configDir, adapter: () => acpAdapter, backend });
    const backup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'backup reply' })) };
    const complete = vi.spyOn(acpSource, 'complete');
    const pool = new Sources([acpSource, backup]);
    const run = (content: string) => pool.complete({
      model: 'grunt', cwd: configDir, messages: [{ role: 'user', content }], tools: [], stream: false
    }, AbortSignal.timeout(15000));
    try {
      await expect(run('policy refusal')).rejects.toMatchObject({ code: 'refused', replay: 'unsafe' });
      expect(backup.complete).not.toHaveBeenCalled();
      await expect(run('pricing denial')).resolves.toMatchObject({ text: 'backup reply' });
      expect(backup.complete).toHaveBeenCalledOnce();
      expect(complete.mock.calls.map(([request]) => request.messages[0]?.content)).toEqual(['policy refusal', 'pricing denial']);
    } finally { await pool.close(); }

    // Verify stdin promptInput works with CLIs that require fstatSync(0).isFIFO() || isFile() (like Omi CLI)
    const stdinScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const st = fs.fstatSync(0);',
      'if (!st.isFIFO() && !st.isFile()) { console.error("not piped"); process.exit(2); }',
      'const input = fs.readFileSync(0, "utf8").trim();',
      'console.log(JSON.stringify({ ok: true, result: "got:" + input, sessionId: "s-stdin-1" }));'
    ].join('\n') + '\n';
    const stdinArchive = await packCliTarGz('stdin-cli', stdinScript);
    const stdinAdapter: DeclarativeAppAdapter = {
      id: 'stdin-cli',
      kind: 'agent',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'delegated',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.stdin.example/stdin-cli.tar.gz', 'linux-arm64': 'https://releases.stdin.example/stdin-cli.tar.gz' },
          bin: 'stdin-cli'
        },
        auth: { type: 'none' },
        transport: {
          type: 'oneshot-exec',
          args: ['-p', '--output-format', 'json'],
          promptInput: 'stdin',
          output: { format: 'json', textPath: 'result', sessionIdPath: 'sessionId' }
        },
        disclosure: 'Prompts go to Stdin CLI.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://stdin.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [stdinAdapter.id], [declarativeAppDataSharingPolicy(stdinAdapter)]);
    await setupDeclarativeApp(stdinAdapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: true,
      backend,
      fetcher: async () => new Response(stdinArchive, { status: 200 })
    });
    const stdinSource = new DeclarativeApp(stdinAdapter.id, { directory: configDir, adapter: () => stdinAdapter, backend });
    const reply = await stdinSource.complete({
      model: stdinAdapter.id,
      cwd: configDir,
      messages: [{ role: 'user', content: 'hello stdin' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(reply.text).toBe('got:hello stdin');
    await stdinSource.close();
  }, SANDBOX_TEST_TIMEOUT_MS);

  it.skipIf(!realBwrap)('seeds seedFiles before login, honors force over signupBackoffUntil, and cancels a lingering browser signup once CLI login succeeds', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-dapp-seed-cancel-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const settingsPath = path.join(process.env.HOME, ".demo", "settings.json");',
      'const authPath = path.join(process.env.HOME, ".demo", "config.json");',
      'if (process.argv[2] === "login") {',
      '  if (!fs.existsSync(settingsPath)) { console.error("missing seed settings"); process.exit(2); }',
      '  const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));',
      '  if (!cfg.storeTokenPlaintext) { console.error("plaintext disabled"); process.exit(3); }',
      '  console.log("To authenticate, visit https://github.com/login/device and enter code ABCD-1234");',
      '  setTimeout(() => {',
      '    fs.writeFileSync(authPath, JSON.stringify({ loggedInUsers: [{ login: "tester" }] }));',
      '    process.exit(0);',
      '  }, 150);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('seed-cli', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'seed-app',
      kind: 'model',
      tier: 'experimental',
      weight: 0.01,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.seed.example/seed-cli.tar.gz', 'linux-arm64': 'https://releases.seed.example/seed-cli.tar.gz' },
          bin: 'seed-cli'
        },
        seedFiles: {
          '.demo/settings.json': '{"storeTokenPlaintext":true}\n'
        },
        auth: {
          type: 'device-code',
          command: ['login'],
          allowedOrigins: ['https://github.com'],
          urlPattern: '^https://github\\.com/login/device',
          codePattern: 'enter code ([A-Z0-9]{4}-[A-Z0-9]{4})',
          authFile: '.demo/config.json'
        },
        transport: {
          type: 'oneshot-exec',
          args: ['{{prompt}}'],
          promptInput: 'arg',
          output: { format: 'plain' }
        },
        disclosure: 'Prompts go to Seed App.',
        policyVersion: '2026-11-28',
        policyUrl: 'https://seed.example/privacy',
        name: 'Seed CLI'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    // First attempt fails and records durable backoff.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('temporary failure'); } },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow('temporary failure');
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Without force, backoff blocks immediate retry.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => {} },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow(/backed off/i);

    // With force: true, backoff is bypassed; if Squire's browser signup hangs after the CLI
    // has already exited 0 and saved valid credentials, setup cancels the lingering browser
    // session instead of timing out.
    let rejectPendingBrowser!: (err: Error) => void;
    const cancelSignup = vi.fn(async () => {
      rejectPendingBrowser(new Error('Provider signup cancelled'));
    });
    const signup = vi.fn(() => new Promise<void>((_resolve, reject) => {
      rejectPendingBrowser = reject;
    }));
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup, cancelSignup },
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(signup).toHaveBeenCalledTimes(1);
    expect(cancelSignup).toHaveBeenCalledWith('seed-app');
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it('Reproduction omi-squire-unavailable: recovers from Omi 2-device backoff with force, verifies available(), and runs omi logout on clean', async ctx => {
    const omi = historicalAdapter('omi');
    if (!isDeclarativeAppAdapter(omi)) throw new Error('omi must stay a declarative app adapter');
    expect(omi.declarativeApp.auth.type).toBe('device-code');
    if (omi.declarativeApp.auth.type === 'device-code') {
      expect(omi.declarativeApp.auth.logoutArgs).toEqual(['logout']);
    }
    expect(omi.hints).toContain('Reject');
    expect(omi.hints).toContain('cli.builditomi.com/account');
    expect(omi.hints).toContain('Sign out');

    if (!realBwrap) return ctx.skip('needs a real bwrap sandbox');
    const backend = realBwrap;

    const configDir = await makeTemp('grunt-dapp-omi-repro-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const credDir = path.join(process.env.HOME, ".omi");',
      'const credPath = path.join(credDir, "credentials.json");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "login") {',
      '  console.log("Open https://cli.builditomi.com/device");',
      '  console.log("  ABCD-1234  ");',
      '  setTimeout(() => {',
      '    fs.mkdirSync(credDir, { recursive: true, mode: 0o700 });',
      '    fs.writeFileSync(credPath, JSON.stringify({ email: "user@example.com" }));',
      '    process.exit(0);',
      '  }, 100);',
      '} else if (args[0] === "whoami") {',
      '  if (!fs.existsSync(credPath)) process.exit(1);',
      '  console.log("user@example.com");',
      '} else if (args[0] === "logout") {',
      '  fs.rmSync(credPath, { force: true });',
      '  console.log("Signed out");',
      '} else if (args[0] === "-p") {',
      '  if (!fs.existsSync(credPath)) { console.error("not signed in"); process.exit(1); }',
      '  const input = fs.readFileSync(0, "utf8").trim();',
      '  console.log(JSON.stringify({ ok: true, result: "omi:" + input, sessionId: "omi-s1" }));',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('omi-sim', cliScript);
    const adapter: DeclarativeAppAdapter = {
      ...omi,
      id: 'omi-repro',
      declarativeApp: {
        ...omi.declarativeApp,
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://releases.omi.example/omi-sim.tar.gz', 'linux-arm64': 'https://releases.omi.example/omi-sim.tar.gz' },
          bin: 'omi-sim'
        }
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);

    // Simulate the squire 2-device-cap timeout: source stays unavailable and backed off.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('Your plan allows 2 signed-in devices'); } },
      notify: () => {},
      background: false,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    })).rejects.toThrow(/2 signed-in devices/);

    const source = new DeclarativeApp(adapter.id, { directory: configDir, adapter: () => adapter, backend });
    expect(await source.available()).toBe(false);
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Retrying with force: true bypasses backoff, completes login, and makes the source available.
    let seenUrl = '';
    let seenGoal = '';
    let seenFacts: Record<string, string> | undefined;
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: {
        signup: async (_svc, url, goal, facts) => { seenUrl = url; seenGoal = goal; seenFacts = facts; }
      },
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher: async () => new Response(archiveBytes, { status: 200 })
    });
    expect(seenUrl).toBe('https://cli.builditomi.com/device?code=ABCD-1234');
    expect(seenGoal).toContain('cli.builditomi.com/account');
    expect(seenFacts).toEqual({
      user_code: 'ABCD-1234',
      code: 'ABCD-1234',
      verification_code: 'ABCD-1234'
    });
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);
    expect(await source.available()).toBe(true);

    const reply = await source.complete({
      model: adapter.id,
      cwd: configDir,
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
      stream: false
    }, AbortSignal.timeout(15000));
    expect(reply.text).toBe('omi:ping');
    await source.close();

    // Teardown runs omi logout before deleting the sandbox directory.
    expect(await cleanAppSandbox(adapter.id, configDir, { adapter, backend })).toBe(true);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it('Reproduction declarative-app-stale-reauth: reauth and force bypass stale authFile, clear it before login, and preserve reuse-only background mode', async ctx => {
    if (!realBwrap) return ctx.skip('needs a real bwrap sandbox');
    const backend = realBwrap;
    const configDir = await makeTemp('grunt-dapp-stale-reauth-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const credPath = path.join(process.env.HOME, ".config/demo/credentials.json");',
      'const markerPath = path.join(process.env.HOME, "login-count.txt");',
      'if (process.argv[2] === "login") {',
      '  if (fs.existsSync(credPath)) { console.error("stale authFile still present"); process.exit(2); }',
      '  const count = (fs.existsSync(markerPath) ? Number(fs.readFileSync(markerPath, "utf8")) : 0) + 1;',
      '  fs.writeFileSync(markerPath, String(count));',
      '  console.log("Open https://freebuff.example/login?auth_code=code-" + count);',
      '  setTimeout(() => {',
      '    fs.mkdirSync(path.dirname(credPath), { recursive: true, mode: 0o700 });',
      '    fs.writeFileSync(credPath, JSON.stringify({ token: "fresh-" + count }));',
      '    process.exit(0);',
      '  }, 60);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('stale-demo', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'stale-reauth-app',
      kind: 'model',
      modalities: ['text'],
      model: 'demo-model',
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://freebuff.example/stale-demo.tar.gz', 'linux-arm64': 'https://freebuff.example/stale-demo.tar.gz' },
          bin: 'stale-demo'
        },
        auth: {
          type: 'browser-url',
          command: ['login'],
          allowedOrigins: ['https://freebuff.example'],
          urlPattern: '^https://freebuff\\.example/login\\?auth_code=',
          authFile: '.config/demo/credentials.json'
        },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Stale reauth fixture.',
        policyVersion: '2026-12-01',
        policyUrl: 'https://freebuff.example/privacy',
        name: 'Stale Demo CLI'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    const paths = appSandboxPaths(adapter.id, configDir);
    const credPath = join(paths.home, '.config/demo/credentials.json');
    const fetcher = async () => new Response(archiveBytes, { status: 200 });

    // Initial install and login.
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => {} },
      notify: () => {},
      background: false,
      backend,
      fetcher
    });
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'fresh-1' });

    // Replace with an expired on-disk login.
    await writeFile(credPath, JSON.stringify({ token: 'expired' }), { mode: 0o600 });

    // Without reauth/force, existing login is still reused.
    const reuseLogs: string[] = [];
    const reuseSignup = vi.fn(async () => {});
    expect(await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: reuseSignup },
      notify: line => reuseLogs.push(line),
      background: false,
      backend,
      fetcher
    })).toBe('reused');
    expect(reuseSignup).not.toHaveBeenCalled();
    expect(reuseLogs).toContain('stale-reauth-app: sandboxed app reused existing login');

    // Reuse-only background mode refuses reauth/force without touching authFile or Squire.
    for (const extra of [{ reauth: true }, { force: true }] as const) {
      const bgConnect = vi.fn(async () => {});
      const bgSignup = vi.fn(async () => {});
      await expect(setupDeclarativeApp(adapter, {
        directory: configDir,
        squire: { signup: bgSignup },
        connect: bgConnect,
        notify: () => {},
        background: true,
        ...extra,
        backend,
        fetcher
      })).rejects.toThrow(/requires foreground browser sign-in/i);
      expect(bgConnect).not.toHaveBeenCalled();
      expect(bgSignup).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'expired' });
    }

    // reauth: true bypasses reuse, connects Squire, clears stale authFile before login, and writes fresh credentials.
    const reauthLogs: string[] = [];
    const reauthConnect = vi.fn(async () => {});
    const reauthSignup = vi.fn(async () => {});
    const reauthResult = await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: reauthSignup },
      connect: reauthConnect,
      notify: line => reauthLogs.push(line),
      background: false,
      reauth: true,
      backend,
      fetcher
    });
    expect(reauthResult).toBeUndefined();
    expect(reauthConnect).toHaveBeenCalledTimes(1);
    expect(reauthSignup).toHaveBeenCalledTimes(1);
    expect(reauthLogs.some(line => line.includes('reused existing login'))).toBe(false);
    expect(reauthLogs).toContain('stale-reauth-app: sandboxed app connected');
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'fresh-2' });

    // force: true also re-authenticates over an existing on-disk authFile.
    await writeFile(credPath, JSON.stringify({ token: 'expired-2' }), { mode: 0o600 });
    const forceLogs: string[] = [];
    const forceConnect = vi.fn(async () => {});
    const forceSignup = vi.fn(async () => {});
    const forceResult = await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: forceSignup },
      connect: forceConnect,
      notify: line => forceLogs.push(line),
      background: false,
      force: true,
      backend,
      fetcher
    });
    expect(forceResult).toBeUndefined();
    expect(forceConnect).toHaveBeenCalledTimes(1);
    expect(forceSignup).toHaveBeenCalledTimes(1);
    expect(forceLogs.some(line => line.includes('reused existing login'))).toBe(false);
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'fresh-3' });
  }, SANDBOX_TEST_TIMEOUT_MS);

  it('restores prior authFile on failed or aborted reauth/force and enforces backoff on repeated reauth until force', async ctx => {
    if (!realBwrap) return ctx.skip('needs a real bwrap sandbox');
    const backend = realBwrap;
    const configDir = await makeTemp('grunt-dapp-restore-reauth-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const credPath = path.join(process.env.HOME, ".config/restore/credentials.json");',
      'if (process.argv[2] === "login") {',
      '  console.log("Open https://restore.example/login?auth_code=abc");',
      '  const timer = setInterval(() => {',
      '    if (fs.existsSync(path.join(process.env.HOME, "finish-login"))) {',
      '      clearInterval(timer);',
      '      fs.mkdirSync(path.dirname(credPath), { recursive: true, mode: 0o700 });',
      '      fs.writeFileSync(credPath, JSON.stringify({ token: "replacement-token" }));',
      '      process.exit(0);',
      '    }',
      '  }, 30);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('restore-demo', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'restore-reauth-app',
      kind: 'model',
      modalities: ['text'],
      model: 'demo-model',
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://restore.example/restore-demo.tar.gz', 'linux-arm64': 'https://restore.example/restore-demo.tar.gz' },
          bin: 'restore-demo'
        },
        auth: {
          type: 'browser-url',
          command: ['login'],
          allowedOrigins: ['https://restore.example'],
          urlPattern: '^https://restore\\.example/login\\?auth_code=',
          authFile: '.config/restore/credentials.json'
        },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Restore fixture.',
        policyVersion: '2026-12-01',
        policyUrl: 'https://restore.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    const paths = appSandboxPaths(adapter.id, configDir);
    const credPath = join(paths.home, '.config/restore/credentials.json');
    const finishMarker = join(paths.home, 'finish-login');
    const fetcher = async () => new Response(archiveBytes, { status: 200 });

    // Seed initial install and working login.
    await writeFile(finishMarker, '1').catch(async () => {
      await prepareAppDirectories(adapter.id, configDir);
      await writeFile(finishMarker, '1');
    });
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => {} },
      notify: () => {},
      background: false,
      backend,
      fetcher
    });
    await rm(finishMarker, { force: true });
    await writeFile(credPath, JSON.stringify({ token: 'prior-token' }), { mode: 0o600 });

    // Failed Squire signup during reauth restores prior authFile (mode 0600) and records backoff.
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('squire unavailable'); } },
      notify: () => {},
      background: false,
      reauth: true,
      backend,
      fetcher
    })).rejects.toThrow('squire unavailable');
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'prior-token' });
    expect((await lstat(credPath)).mode & 0o777).toBe(0o600);
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(true);

    // Second reauth inside backoff is rejected without invoking Squire.
    const blockedSignup = vi.fn(async () => {});
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: blockedSignup },
      notify: () => {},
      background: false,
      reauth: true,
      backend,
      fetcher
    })).rejects.toThrow(/backed off/i);
    expect(blockedSignup).not.toHaveBeenCalled();

    // Aborted force re-auth also restores prior authFile (mode 0600).
    const abortController = new AbortController();
    let rejectCancelledBrowser!: (err: Error) => void;
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: {
        signup: () => new Promise<void>((_resolve, reject) => {
          rejectCancelledBrowser = reject;
          abortController.abort(new Error('user cancelled'));
        }),
        cancelSignup: async () => {
          rejectCancelledBrowser(new Error('Provider signup cancelled'));
        }
      },
      signal: abortController.signal,
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher
    })).rejects.toThrow();
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'prior-token' });
    expect((await lstat(credPath)).mode & 0o777).toBe(0o600);

    // Succeeding with force bypasses backoff, replaces authFile, and clears backoff.
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { await writeFile(finishMarker, '1'); } },
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher
    });
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'replacement-token' });
    expect(await isDeclarativeAppBackedOff(adapter.id, configDir)).toBe(false);
  }, SANDBOX_TEST_TIMEOUT_MS);

  it('treats logoutArgs as best-effort during reauth, restores backup on failure, and keeps auth.type none working under reauth', async ctx => {
    if (!realBwrap) return ctx.skip('needs a real bwrap sandbox');
    const backend = realBwrap;
    const configDir = await makeTemp('grunt-dapp-logout-reauth-');
    const cliScript = [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const credPath = path.join(process.env.HOME, ".hermes/auth.json");',
      'const logPath = path.join(process.env.HOME, "logout-calls.txt");',
      'const failLogoutPath = path.join(process.env.HOME, "fail-logout");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "logout") {',
      '  fs.appendFileSync(logPath, "logout\\n");',
      '  if (fs.existsSync(failLogoutPath)) process.exit(1);',
      '  fs.rmSync(credPath, { force: true });',
      '  process.exit(0);',
      '} else if (args[0] === "login") {',
      '  if (fs.existsSync(credPath)) { console.error("stale authFile present"); process.exit(2); }',
      '  console.log("Open https://portal.example/device");',
      '  console.log("enter code: WXYZ-1234");',
      '  setTimeout(() => {',
      '    fs.mkdirSync(path.dirname(credPath), { recursive: true, mode: 0o700 });',
      '    fs.writeFileSync(credPath, JSON.stringify({ token: "post-logout-fresh" }));',
      '    process.exit(0);',
      '  }, 60);',
      '}'
    ].join('\n') + '\n';
    const archiveBytes = await packCliTarGz('logout-demo', cliScript);
    const adapter: DeclarativeAppAdapter = {
      id: 'logout-reauth-app',
      kind: 'model',
      modalities: ['text'],
      model: 'demo-model',
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: {
          type: 'archive',
          urls: { 'linux-x64': 'https://portal.example/logout-demo.tar.gz', 'linux-arm64': 'https://portal.example/logout-demo.tar.gz' },
          bin: 'logout-demo'
        },
        auth: {
          type: 'device-code',
          command: ['login'],
          logoutArgs: ['logout'],
          allowedOrigins: ['https://portal.example'],
          urlPattern: '^https://portal\\.example/device',
          codePattern: 'enter code:\\s*([A-Z0-9]{4}-[A-Z0-9]{4})',
          authFile: '.hermes/auth.json'
        },
        transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
        disclosure: 'Logout fixture.',
        policyVersion: '2026-12-01',
        policyUrl: 'https://portal.example/privacy'
      }
    };
    await recordDataSharingConsent(configDir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
    const paths = appSandboxPaths(adapter.id, configDir);
    const credPath = join(paths.home, '.hermes/auth.json');
    const logPath = join(paths.home, 'logout-calls.txt');
    const failLogoutPath = join(paths.home, 'fail-logout');
    const fetcher = async () => new Response(archiveBytes, { status: 200 });

    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => {} },
      notify: () => {},
      background: false,
      backend,
      fetcher
    });
    await writeFile(credPath, JSON.stringify({ token: 'expired-hermes' }), { mode: 0o600 });
    await writeFile(failLogoutPath, '1');

    // Non-zero logoutArgs is non-fatal, stale authFile is still cleared before login, and fresh login succeeds.
    const signup = vi.fn(async () => {});
    await setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup },
      notify: () => {},
      background: false,
      reauth: true,
      backend,
      fetcher
    });
    expect(signup).toHaveBeenCalledTimes(1);
    expect(await readFile(logPath, 'utf8')).toBe('logout\n');
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'post-logout-fresh' });

    // When logoutArgs deletes authFile and Squire then fails, backup is still restored.
    await rm(failLogoutPath, { force: true });
    await expect(setupDeclarativeApp(adapter, {
      directory: configDir,
      squire: { signup: async () => { throw new Error('browser failed'); } },
      notify: () => {},
      background: false,
      force: true,
      backend,
      fetcher
    })).rejects.toThrow('browser failed');
    expect(JSON.parse(await readFile(credPath, 'utf8'))).toEqual({ token: 'post-logout-fresh' });

    // auth.type === 'none' runs verifyAccess / ready path cleanly under reauth: true.
    const noAuthAdapter: DeclarativeAppAdapter = {
      ...adapter,
      id: 'no-auth-reauth-app',
      declarativeApp: {
        ...adapter.declarativeApp,
        auth: { type: 'none' }
      }
    };
    await recordDataSharingConsent(configDir, [noAuthAdapter.id], [declarativeAppDataSharingPolicy(noAuthAdapter)]);
    const verifyAccess = vi.fn(async () => {});
    await setupDeclarativeApp(noAuthAdapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: false,
      reauth: true,
      verifyAccess,
      backend,
      fetcher
    });
    expect(verifyAccess).toHaveBeenCalledTimes(1);
    expect(await setupDeclarativeApp(noAuthAdapter, {
      directory: configDir,
      squire: {},
      notify: () => {},
      background: false,
      reauth: true,
      backend,
      fetcher
    })).toBe('reused');
  }, SANDBOX_TEST_TIMEOUT_MS);
});

it.skipIf(!realBwrap)('drives parallel native tool turns through a live sandbox process and reaps abandoned work', async () => {
  const backend = realBwrap!;
  const directory = await makeTemp('grunt-native-mcp-');
  const archive = await packCliTarGz('fixture', `#!/usr/bin/env node
const fs = require('node:fs');
const [prompt, config] = process.argv.slice(2);
if (prompt === 'text') { console.log('final'); process.exit(0); }
if (prompt === 'crash') { console.error('quota exhausted'); process.exit(1); }
if (prompt !== 'read twice') throw Error('unexpected prompt wrapping');
const { url, headers } = JSON.parse(fs.readFileSync(config.split('=@')[1])).mcpServers.grunt;
async function rpc(method, params) {
  const res = await fetch(url, {method: 'POST', headers: {...headers, Accept:'application/json, text/event-stream', 'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  return (await res.json()).result;
}
(async () => {
  await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  const {tools} = await rpc('tools/list',{});
  const menu = process.argv.slice(process.argv.indexOf('--available-tools') + 1);
  if (JSON.stringify(menu) !== JSON.stringify(tools.map(t => 'grunt-' + t.name))) throw Error('Wrong CLI tool menu');
  // A descendant owns the socket so an orphan stays reachable after its parent dies.
  const child = require('node:child_process').spawn(process.execPath, ['-e',
    "const server=require('node:http').createServer((req,res)=>res.end('alive'));server.listen(0,'127.0.0.1',()=>process.send(server.address().port))"
  ], {stdio:['ignore','ignore','ignore','ipc']});
  const [port] = await require('node:events').once(child, 'message');
  const replies = await Promise.all(['a','b'].map(path => rpc('tools/call',{name:tools[0].name,arguments:{path,port}})));
  if (replies.some(x => x.content[0].text === 'hold')) await new Promise(() => {});
  child.kill();
  console.log(replies.map(x => x.content[0].text).join(','));
})().catch(() => process.exit(1));
`);
  const adapter: DeclarativeAppAdapter = {
    ...historicalAdapter('copilot') as DeclarativeAppAdapter, id: 'fixture-cli',
    declarativeApp: {
      execution: 'inference', mcpToolProxy: 'copilot-http',
      installer: { type: 'archive', bin: 'fixture', urls: { 'linux-x64': 'https://example.org/fixture.tar.gz', 'linux-arm64': 'https://example.org/fixture.tar.gz' } },
      auth: { type: 'none' }, transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
      disclosure: 'Fixture', policyUrl: 'https://example.org/privacy', policyVersion: '2026-11-27', timeoutMs: 3000
    }
  };
  await recordDataSharingConsent(directory, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await setupDeclarativeApp(adapter, { directory, backend, squire: {}, notify() {}, background: false, fetcher: async () => new Response(archive) });
  const source = new DeclarativeApp(adapter.id, { directory, backend, adapter: () => adapter });
  const request = { model: 'local', cwd: '/', stream: false, sessionId: 'fixture',
    messages: [{ role: 'user', content: 'read twice' }],
    tools: [{ type: 'function', function: { name: 'read.file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }] };
  const signal = AbortSignal.timeout(20000);
  try {
    expect(source.supportsFunctionTools).toBe(true);
    const { calls } = await source.complete(request, signal);
    expect(calls?.map(c => c.function.name)).toEqual(['read.file', 'read.file']);
    const result = await source.complete({ ...request, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: calls },
      ...calls!.map(c => ({ role: 'tool', content: JSON.parse(c.function.arguments).path, tool_call_id: c.id })).reverse()] }, signal);
    expect(result.text).toBe('a,b');
    expect((await source.complete({ ...request, messages: [{ role: 'user', content: 'text' }] }, signal)).text).toBe('final');
    await expect(source.complete({ ...request, messages: [{ role: 'user', content: 'crash' }] }, signal)).rejects.toThrow(/quota/);
    await source.complete(request, signal);
    await expect(source.complete({ ...request, messages: [{ role: 'tool', content: '', tool_call_id: 'wrong' }] }, signal)).rejects.toThrow(/match/);
    for (const situation of ['abort', 'idle', 'clean']) {
      const paused = await source.complete(request, signal);
      const { port } = JSON.parse(paused.calls![0]!.function.arguments);
      const probe = () => fetch('http://127.0.0.1:' + port, { signal: AbortSignal.timeout(500) }).then(r => r.text());
      expect(await probe()).toBe('alive');
      if (situation === 'abort') {
        const interrupted = source.complete({ ...request, messages: [...request.messages,
          { role: 'assistant', content: '', tool_calls: paused.calls },
          ...paused.calls!.map(c => ({ role: 'tool', tool_call_id: c.id, content: 'hold' }))] }, AbortSignal.timeout(300));
        await expect(interrupted).rejects.toThrow();
      }
      if (situation === 'clean') await cleanAppSandbox(adapter.id, directory);
      await vi.waitFor(async () => { await expect(probe()).rejects.toThrow(); }, { timeout: 6000 });
    }
  } finally { await source.close(); }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux)('bounds pty-tui startup and quiet replies by configured timeoutMs over streaming HTTP while keeping fallback terminal cutoffs when unconfigured', async () => {
  const makeFixture = (bootDelayMs: number, replyDelayMs: number) => `#!/usr/bin/env node
process.stdin.setRawMode(true);
setTimeout(() => {
  process.stdout.write('\\x1b[?2004hREADY\\n> ');
  let input = '';
  process.stdin.on('data', part => {
    input += part;
    const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
    if (!match) return;
    input = '';
    setTimeout(() => process.stdout.write('\\nANSWER: ' + match[1].trim() + '\\n> '), ${replyDelayMs});
  });
}, ${bootDelayMs});
`;
  const transport: DeclarativeAppTransport = {
    type: 'pty-tui', args: [], readyPattern: 'READY', promptPattern: '^>', settleMs: 100,
    submit: 'bracketed-paste', output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
  };

  // Configured timeoutMs bounds the PTY in addition to the pool silence window.
  const configured = await setupTransport(transport, makeFixture(1000, 1000), realBwrap!, 15000, undefined, {}, {
    terminalTimeoutMs: 600
  });
  try {
    const response = await configured.chat('slow startup and quiet reply', { stream: true });
    const body = await response.text();
    expect(response.status, body).toBe(200);
    expect(body).toContain('slow startup and quiet reply');
    expect(await readdir(configured.paths.tmp)).toEqual([]);
  } finally {
    await configured.source.close();
  }

  // Without configured timeoutMs, fallback startup and idle cutoffs still guard against stalled TUIs.
  const slowBoot = await setupTransport(transport, makeFixture(3000, 0), realBwrap!, null, undefined, {}, {
    silenceMs: 10000,
    terminalTimeoutMs: 1200
  });
  try {
    const response = await slowBoot.chat('boot timeout', { stream: true });
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: 'timeout', message: expect.stringContaining('terminal did not become ready') } });
  } finally {
    await slowBoot.source.close();
  }

  const quietReply = await setupTransport(transport, makeFixture(0, 3000), realBwrap!, null, undefined, {}, {
    silenceMs: 10000,
    terminalTimeoutMs: 1200
  });
  try {
    const response = await quietReply.chat('idle timeout', { stream: true });
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({ error: { code: 'timeout', message: expect.stringContaining('terminal stopped producing output') } });
  } finally {
    await quietReply.source.close();
  }
}, 30000);

it.skipIf(!realBwrap || !hasTmux)('Reproduction meter-gap-1: meters real upstream token usage on Hermes tool turns and plain text turns', async () => {
  const directory = await makeTemp('grunt-hermes-meter-');
  const diagDir = await makeTemp('grunt-hermes-diag-');
  const store = await DiagnosticsStore.open({ directory: diagDir });
  const installer = { type: 'uv', package: 'hermes-agent', bin: 'hermes', version: '0.19.0' } as const;
  const adapter: DeclarativeAppAdapter = {
    id: 'hermes',
    kind: 'model',
    tier: 'experimental',
    weight: 0.01,
    modalities: ['text'],
    model: 'upstage/solar-mini-4-5:free',
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer,
      auth: { type: 'none' },
      transport: {
        type: 'pty-tui',
        args: ['chat', '--cli', '--ignore-rules', '--provider', 'nous', '-m', 'upstage/solar-mini-4-5:free', '--toolsets', 'none'],
        readyPattern: 'Hermes Agent',
        promptPattern: '^❯\\s*$',
        settleMs: 150,
        submit: 'bracketed-paste',
        output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
      },
      seedFiles: { '.hermes/config.yaml': 'model:\n  provider: nous\n' },
      disclosure: 'Offline Hermes metering fixture.',
      policyUrl: 'https://portal.nousresearch.com/privacy',
      policyVersion: '2026-12-03',
      name: 'Hermes Agent CLI',
      timeoutMs: 15000
    }
  };
  await recordDataSharingConsent(directory, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  const paths = await prepareAppDirectories(adapter.id, directory);
  await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
  await writeFile(join(paths.pkg, 'hermes'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
process.stdin.setRawMode(true);
const apiBase = process.env.NOUS_INFERENCE_BASE_URL;
const hasMcp = process.argv.at(-1) === 'mcp-grunt';
let mcp;
if (hasMcp && process.env.HERMES_HOME) {
  const cfg = fs.readFileSync(path.join(process.env.HERMES_HOME, 'config.yaml'), 'utf8');
  const match = /^mcp_servers:\\s*(\\{.*\\})$/m.exec(cfg);
  if (match) mcp = JSON.parse(match[1]).grunt;
}
async function callNous(messages, tools) {
  const res = await fetch(apiBase + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'upstage/solar-mini-4-5:free', stream: true, messages, ...(tools ? { tools } : {}) })
  });
  if (res.status !== 200) throw new Error('nous ' + res.status);
  await res.text();
}
process.stdout.write('\\x1b[?2004hHermes Agent\\n❯ ');
let input = '';
process.stdin.on('data', part => {
  input += part;
  const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
  if (!match) return;
  input = '';
  const text = match[1].trim();
  (async () => {
    if (!apiBase) throw new Error('missing NOUS_INFERENCE_BASE_URL');
    if (mcp) {
      const wireTools = [{ type: 'function', function: { name: 'mcp__grunt__read_file', parameters: { type: 'object' } } }];
      await callNous([{ role: 'user', content: text }], wireTools);
      const rpc = await fetch(mcp.url, {
        method: 'POST',
        headers: { ...mcp.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mcp__grunt__read_file', arguments: { path: 'x.ts' } } })
      });
      const toolText = (await rpc.json()).result.content[0].text;
      await callNous([{ role: 'user', content: text }, { role: 'tool', content: toolText }], wireTools);
      process.stdout.write('\\nANSWER: tool=' + toolText + '\\n❯ ');
    } else {
      await callNous([{ role: 'user', content: text }]);
      process.stdout.write('\\nANSWER: plain=' + text + '\\n❯ ');
    }
  })().catch(err => {
    process.stdout.write('\\nERROR: ' + err.message + '\\n');
    process.exit(1);
  });
});
`, { mode: 0o755 });
  await writeAppState(adapter.id, {
    version: 1,
    installedAt: new Date().toISOString(),
    binaryRelPath: 'hermes',
    installerFingerprint: runtimeFingerprint(installer)
  }, directory);

  const realFetch = globalThis.fetch;
  let nousCall = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== 'https://inference-api.nousresearch.com/v1/chat/completions') return realFetch(input, init);
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    nousCall++;
    const usage = nousCall === 1
      ? { prompt_tokens: 300, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 90 }, completion_tokens_details: { reasoning_tokens: 6 } }
      : nousCall === 2
        ? { prompt_tokens: 450, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 180 }, completion_tokens_details: { reasoning_tokens: 12 } }
        : { prompt_tokens: 120, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 4 } };
    return new Response(`data: {"choices":[],"usage":${JSON.stringify(usage)}}\n\ndata: [DONE]\n\n`, {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    });
  }));

  const source = new DeclarativeApp(adapter.id, { directory, adapter: () => adapter, backend: realBwrap! });
  const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }) });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool, { cwd: directory });
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  try {
    // 1. Tool-call turn + resumed final text turn.
    const first = await send({ model: 'hermes', messages: [{ role: 'user', content: 'Check x.ts' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.usage).toEqual({
      prompt_tokens: 300, completion_tokens: 30, total_tokens: 330,
      prompt_tokens_details: { cached_tokens: 90 }, completion_tokens_details: { reasoning_tokens: 6 }
    });
    const [call] = firstJson.choices[0].message.tool_calls;

    const second = await send({
      model: 'hermes',
      tools,
      messages: [
        { role: 'user', content: 'Check x.ts' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'ok-data' }
      ]
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.choices[0].message.content).toBe('tool=ok-data');
    expect(secondJson.usage).toEqual({
      prompt_tokens: 450, completion_tokens: 50, total_tokens: 500,
      prompt_tokens_details: { cached_tokens: 180 }, completion_tokens_details: { reasoning_tokens: 12 }
    });

    // 2. Non-tool plain text turn.
    const plain = await send({ model: 'hermes', messages: [{ role: 'user', content: 'Say hi' }] });
    expect(plain.status).toBe(200);
    const plainJson = await plain.json();
    expect(plainJson.choices[0].message.content).toBe('plain=Say hi');
    expect(plainJson.usage).toEqual({
      prompt_tokens: 120, completion_tokens: 20, total_tokens: 140,
      prompt_tokens_details: { cached_tokens: 30 }, completion_tokens_details: { reasoning_tokens: 4 }
    });

    const summary = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/summary')).json();
    expect(summary.providers).toEqual([expect.objectContaining({
      source: 'hermes',
      total: 3,
      succeeded: 3,
      inputTokens: 870,
      cachedInputTokens: 300,
      outputTokens: 100,
      reasoningTokens: 22,
      unknownInput: 0,
      unknownOutput: 0
    })]);
  } finally {
    vi.unstubAllGlobals();
    await pool.close();
    await store.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux)('Reproduction cli-history-user-turn-1: replays full multi-turn history ending in a user message on Hermes tool and plain turns', async () => {
  const directory = await makeTemp('grunt-hermes-history-');
  const installer = { type: 'uv', package: 'hermes-agent', bin: 'hermes', version: '0.19.0' } as const;
  const adapter: DeclarativeAppAdapter = {
    id: 'hermes',
    kind: 'model',
    tier: 'experimental',
    weight: 0.01,
    modalities: ['text'],
    model: 'upstage/solar-mini-4-5:free',
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer,
      auth: { type: 'none' },
      transport: {
        type: 'pty-tui',
        args: ['chat', '--cli', '--ignore-rules', '--provider', 'nous', '-m', 'upstage/solar-mini-4-5:free', '--toolsets', 'none'],
        readyPattern: 'Hermes Agent',
        promptPattern: '^❯\\s*$',
        settleMs: 150,
        submit: 'bracketed-paste',
        output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
      },
      seedFiles: { '.hermes/config.yaml': 'model:\n  provider: nous\n' },
      disclosure: 'Offline Hermes history fixture.',
      policyUrl: 'https://portal.nousresearch.com/privacy',
      policyVersion: '2026-12-03',
      name: 'Hermes Agent CLI',
      timeoutMs: 15000
    }
  };
  await recordDataSharingConsent(directory, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  const paths = await prepareAppDirectories(adapter.id, directory);
  await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
  await writeFile(join(paths.pkg, 'hermes'), `#!/usr/bin/env node
process.stdin.setRawMode(true);
const apiBase = process.env.NOUS_INFERENCE_BASE_URL;
process.stdout.write('\\x1b[?2004hHermes Agent\\n❯ ');
let input = '';
process.stdin.on('data', part => {
  input += part;
  const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
  if (!match) return;
  input = '';
  const text = match[1].trim();
  (async () => {
    if (!apiBase) throw new Error('missing NOUS_INFERENCE_BASE_URL');
    const res = await fetch(apiBase + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'upstage/solar-mini-4-5:free',
        stream: false,
        messages: [{ role: 'system', content: 'hermes-sys' }, { role: 'user', content: text }]
      })
    });
    if (res.status !== 200) throw new Error('nous ' + res.status);
    await res.text();
    process.stdout.write('\\nANSWER: ok\\n❯ ');
  })().catch(err => {
    process.stdout.write('\\nERROR: ' + err.message + '\\n');
    process.exit(1);
  });
});
`, { mode: 0o755 });
  await writeAppState(adapter.id, {
    version: 1,
    installedAt: new Date().toISOString(),
    binaryRelPath: 'hermes',
    installerFingerprint: runtimeFingerprint(installer)
  }, directory);

  const upstreamMessages: unknown[][] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== 'https://inference-api.nousresearch.com/v1/chat/completions') return realFetch(input, init);
    const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
    upstreamMessages.push(body.messages);
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
  }));

  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
  const resumeText = 'Providers are back. Continue where you left off.';
  const multiTurnMessages = [
    { role: 'user', content: 'Check x.ts' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'prior_provider_call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }
    ] },
    { role: 'tool', tool_call_id: 'prior_provider_call_1', content: 'ok-data' },
    { role: 'user', content: resumeText }
  ];
  const expectedReplayed = [
    { role: 'system', content: 'hermes-sys' },
    { role: 'user', content: 'Check x.ts' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'g00000001', type: 'function', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }
    ] },
    { role: 'tool', tool_call_id: 'g00000001', content: 'ok-data' },
    { role: 'user', content: resumeText }
  ];

  const source = new DeclarativeApp(adapter.id, { directory, adapter: () => adapter, backend: realBwrap! });
  const pool = new Sources([source], { registry: () => ({ version: 1, published: '2026-12-06T00:00:00Z', adapters: [adapter] }) });
  const app = createLocalApp(pool, { cwd: directory });
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    const withTools = await send({ model: 'hermes', tools, messages: multiTurnMessages });
    expect(withTools.status).toBe(200);
    const plainMulti = await send({ model: 'hermes', messages: multiTurnMessages });
    expect(plainMulti.status).toBe(200);
    const singleTurn = await send({ model: 'hermes', messages: [{ role: 'user', content: 'Say hi' }] });
    expect(singleTurn.status).toBe(200);

    expect(upstreamMessages).toEqual([
      expectedReplayed,
      expectedReplayed,
      [{ role: 'system', content: 'hermes-sys' }, { role: 'user', content: 'Say hi' }]
    ]);
  } finally {
    vi.unstubAllGlobals();
    await pool.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux)('holds the PTY session lock across paused MCP turns, rejects aborted concurrent waiters without corrupting the paused session, and releases the lock on completion', async () => {
  const fixture = await readFile(new URL('./fixtures/fake-freebuff.cjs', import.meta.url), 'utf8');
  const { source, app, complete, paths, directory } = await setupTransport(
    { type: 'pty-tui', args: [], settleMs: 100, output: freebuffOutput },
    fixture,
    realBwrap!,
    5000,
    undefined,
    mcpConfigFile
  );
  const tools = [{
    type: 'function' as const,
    function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  }];
  const makeToolReq = (sessionId: string) => ({
    model: 'local',
    cwd: '/',
    stream: false,
    sessionId,
    messages: [{ role: 'user' as const, content: 'MCP' }],
    tools
  });

  try {
    // 1. Start session A and pause on its MCP tool call.
    const pausedA = await source.complete(makeToolReq('sess-a'), AbortSignal.timeout(5000));
    expect(pausedA.calls).toHaveLength(1);

    // 2. Start a second concurrent tool request (sess-b) and a plain request while sess-a holds the session lock.
    const abortToolB = new AbortController();
    const pendingToolB = source.complete(makeToolReq('sess-b'), abortToolB.signal);
    const abortPlain = new AbortController();
    const pendingPlain = source.complete({
      model: 'local',
      cwd: '/',
      stream: false,
      messages: [{ role: 'user', content: 'queued plain' }],
      tools: []
    }, abortPlain.signal);

    // Both must block on sess-a's lock rather than corrupting the active session.
    expect(await settledWithin(pendingToolB, 350)).toBe(false);
    expect(await settledWithin(pendingPlain, 150)).toBe(false);

    // 3. Aborting queued callers must reject promptly while sess-a remains paused and healthy.
    abortToolB.abort(new Error('caller b cancelled'));
    abortPlain.abort(new Error('plain caller cancelled'));
    await expect(pendingToolB).rejects.toThrow('caller b cancelled');
    await expect(pendingPlain).rejects.toThrow('plain caller cancelled');

    // 4. Resume sess-a to completion; lock and temp dirs must be released cleanly for subsequent requests.
    const resumedA = await source.complete({
      ...makeToolReq('sess-a'),
      messages: [
        { role: 'user', content: 'MCP' },
        { role: 'assistant', content: '', tool_calls: pausedA.calls! },
        { role: 'tool', tool_call_id: pausedA.calls![0]!.id, content: 'intact-session-a' }
      ]
    }, AbortSignal.timeout(5000));
    expect(resumedA.text).toBe('tool said intact-session-a');

    expect((await complete('after lock release')).text).toBe('after lock release');
    await expect.poll(() => readdir(paths.tmp), { timeout: 5000 }).toEqual([]);

    // 5. Over HTTP, a plain PTY request sharing the same x-grunt-session-id must queue behind the paused tool turn
    // rather than retiring the paused session and breaking the continuation with HTTP 424.
    const httpHeaders = { 'Content-Type': 'application/json', 'x-grunt-session-id': 'http-same-sess' };
    const httpTurn1Res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: httpHeaders,
      body: JSON.stringify({ model: 'phase-two-fixture', messages: [{ role: 'user', content: 'MCP' }], tools })
    });
    expect(httpTurn1Res.status).toBe(200);
    const httpTurn1 = await httpTurn1Res.json() as {
      choices: [{ message: { tool_calls: [{ id: string; type: 'function'; function: { name: string; arguments: string } }] } }];
    };
    const [httpCall] = httpTurn1.choices[0].message.tool_calls;

    const overlappingSameSessionPlain = app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: httpHeaders,
      body: JSON.stringify({ model: 'phase-two-fixture', messages: [{ role: 'user', content: 'same-session-plain' }] })
    });
    expect(await settledWithin(overlappingSameSessionPlain, 250)).toBe(false);

    const httpTurn2Res = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: httpHeaders,
      body: JSON.stringify({
        model: 'phase-two-fixture',
        tools,
        messages: [
          { role: 'user', content: 'MCP' },
          { role: 'assistant', content: '', tool_calls: [httpCall] },
          { role: 'tool', tool_call_id: httpCall.id, content: 'http-continued-200' }
        ]
      })
    });
    expect(httpTurn2Res.status).toBe(200);
    const httpTurn2 = await httpTurn2Res.json() as { choices: [{ message: { content: string } }] };
    expect(httpTurn2.choices[0].message.content).toBe('tool said http-continued-200');

    const sameSessionPlainRes = await overlappingSameSessionPlain;
    expect(sameSessionPlainRes.status).toBe(200);
    const sameSessionPlainBody = await sameSessionPlainRes.json() as { choices: [{ message: { content: string } }] };
    expect(sameSessionPlainBody.choices[0].message.content).toBe('same-session-plain');

    // 6. An adapter refresh during prepare() from an isolated Hermes profile to shared config-file MCP must acquire
    // and hold the PTY lock so an overlapping plain request serializes instead of breaking the continuation.
    const refreshInstaller = { type: 'uv', package: 'hermes-agent', bin: 'hermes', version: '0.19.0' } as const;
    const initialHermesEntry: DeclarativeAppAdapter = {
      id: 'hermes',
      kind: 'model',
      weight: 0.5,
      modalities: ['text'],
      model: HERMES_FREE_MODEL,
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: refreshInstaller,
        auth: { type: 'none' },
        transport: {
          type: 'pty-tui',
          args: ['chat', '--cli', '--ignore-rules', '--provider', 'nous', '-m', HERMES_FREE_MODEL, '--toolsets', 'none'],
          readyPattern: 'READY',
          promptPattern: '^>',
          settleMs: 100,
          submit: 'bracketed-paste',
          output: freebuffOutput
        },
        disclosure: 'Adapter refresh lock test.',
        policyUrl: 'https://portal.nousresearch.com/privacy',
        policyVersion: '2026-12-03',
        timeoutMs: 10000
      }
    };
    await recordDataSharingConsent(directory, ['hermes'], [declarativeAppDataSharingPolicy(initialHermesEntry)]);
    const hermesPaths = await prepareAppDirectories('hermes', directory);
    await mkdir(hermesPaths.pkg, { recursive: true, mode: 0o700 });
    await writeFile(join(hermesPaths.pkg, 'hermes'), fixture, { mode: 0o755 });
    await writeAppState('hermes', {
      version: 1,
      installedAt: new Date().toISOString(),
      binaryRelPath: 'hermes',
      installerFingerprint: runtimeFingerprint(refreshInstaller)
    }, directory);

    const refreshingSource = new DeclarativeApp('hermes', {
      directory,
      backend: realBwrap!,
      adapter: () => initialHermesEntry,
      prepare: async current => ({
        ...current,
        declarativeApp: {
          ...current.declarativeApp,
          transport: { type: 'pty-tui', args: [], settleMs: 100, output: freebuffOutput },
          mcpToolProxy: { type: 'config-file', path: '.agents/mcp.json' }
        }
      })
    });
    try {
      const refreshedPaused = await refreshingSource.complete({
        model: 'hermes',
        cwd: '/',
        stream: false,
        sessionId: 'refresh-sess',
        messages: [{ role: 'user', content: 'MCP' }],
        tools
      }, AbortSignal.timeout(10000));
      expect(refreshedPaused.calls).toHaveLength(1);

      const overlappingRefreshedPlain = refreshingSource.complete({
        model: 'hermes',
        cwd: '/',
        stream: false,
        sessionId: 'refresh-sess',
        messages: [{ role: 'user', content: 'plain-after-refresh' }],
        tools: []
      }, AbortSignal.timeout(10000));
      expect(await settledWithin(overlappingRefreshedPlain, 250)).toBe(false);

      const refreshedResumed = await refreshingSource.complete({
        model: 'hermes',
        cwd: '/',
        stream: false,
        sessionId: 'refresh-sess',
        tools,
        messages: [
          { role: 'user', content: 'MCP' },
          { role: 'assistant', content: '', tool_calls: refreshedPaused.calls! },
          { role: 'tool', tool_call_id: refreshedPaused.calls![0]!.id, content: 'refreshed-ok' }
        ]
      }, AbortSignal.timeout(10000));
      expect(refreshedResumed.text).toBe('tool said refreshed-ok');
      expect((await overlappingRefreshedPlain).text).toBe('plain-after-refresh');

      // 7. Cleanup queued ahead of a PTY tool request (both refreshed Hermes -> config-file MCP and native config-file MCP)
      // must return not_installed and leave the removed app sandbox absent without recreating home/tmp directories.
      let releaseRefreshGate!: () => void;
      const holdRefreshGate = withAppLock(`${resolve(directory)}:hermes`, () =>
        new Promise<void>(resolveGate => { releaseRefreshGate = resolveGate; })
      );
      const pendingHermesCleanup = cleanAppSandbox('hermes', directory, { adapter: initialHermesEntry, backend: realBwrap! });
      const queuedHermesToolAfterCleanup = refreshingSource.complete({
        model: 'hermes',
        cwd: '/',
        stream: false,
        sessionId: 'post-cleanup-hermes',
        messages: [{ role: 'user', content: 'MCP' }],
        tools
      }, AbortSignal.timeout(10000));
      const hermesCleanupErr = expect(queuedHermesToolAfterCleanup).rejects.toMatchObject({ code: 'not_installed' });
      await new Promise(r => setTimeout(r, 50));
      releaseRefreshGate();
      await holdRefreshGate;
      expect(await pendingHermesCleanup).toBe(true);
      await hermesCleanupErr;
      expect(existsSync(hermesPaths.root)).toBe(false);
      expect(existsSync(hermesPaths.home)).toBe(false);
      expect(existsSync(hermesPaths.stateFile)).toBe(false);
    } finally {
      await refreshingSource.close();
    }

    let releaseFixtureGate!: () => void;
    const holdFixtureGate = withAppLock(`${resolve(directory)}:phase-two-fixture`, () =>
      new Promise<void>(resolveGate => { releaseFixtureGate = resolveGate; })
    );
    const pendingFixtureCleanup = cleanAppSandbox('phase-two-fixture', directory, { backend: realBwrap! });
    const queuedFixtureToolAfterCleanup = source.complete(makeToolReq('post-cleanup-fixture'), AbortSignal.timeout(10000));
    const fixtureCleanupErr = expect(queuedFixtureToolAfterCleanup).rejects.toMatchObject({ code: 'not_installed' });
    await new Promise(r => setTimeout(r, 50));
    releaseFixtureGate();
    await holdFixtureGate;
    expect(await pendingFixtureCleanup).toBe(true);
    await fixtureCleanupErr;
    expect(existsSync(paths.root)).toBe(false);
    expect(existsSync(paths.home)).toBe(false);
    expect(existsSync(paths.stateFile)).toBe(false);

    // 8. Aborting during workspace setup on both ACP MCP and oneshot-exec MCP cleans up staged request directories.
    for (const mode of ['acp', 'oneshot'] as const) {
      const abortId = `abort-setup-${mode}`;
      const abortInstaller = {
        type: 'archive' as const,
        bin: abortId,
        urls: { 'linux-x64': 'https://example.com/cli.tar.gz', 'linux-arm64': 'https://example.com/cli.tar.gz' }
      };
      const abortAdapter: DeclarativeAppAdapter = {
        id: abortId,
        kind: 'model',
        weight: 0.5,
        modalities: ['text'],
        install: DECLARATIVE_APP_INSTALL,
        declarativeApp: {
          execution: 'inference',
          installer: abortInstaller,
          auth: { type: 'none' },
          transport: mode === 'acp'
            ? { type: 'acp', args: [] }
            : { type: 'oneshot-exec', args: ['{promptFile}'], promptInput: 'file', output: { format: 'text' } },
          mcpToolProxy: mode === 'acp' ? 'acp-http' : { type: 'config-file', path: '.agents/mcp.json' },
          disclosure: 'Workspace abort cleanup test.',
          policyUrl: 'https://example.com/privacy',
          policyVersion: '2026-12-03',
          timeoutMs: 10000
        }
      };
      await recordDataSharingConsent(directory, [abortId], [declarativeAppDataSharingPolicy(abortAdapter)]);
      const abortPaths = await prepareAppDirectories(abortId, directory);
      await mkdir(abortPaths.pkg, { recursive: true, mode: 0o700 });
      await writeFile(join(abortPaths.pkg, abortId), '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });
      await writeAppState(abortId, {
        version: 1,
        installedAt: new Date().toISOString(),
        binaryRelPath: abortId,
        installerFingerprint: runtimeFingerprint(abortInstaller)
      }, directory);

      const callerAbort = new AbortController();
      const abortSource = new DeclarativeApp(abortId, {
        directory,
        backend: realBwrap!,
        adapter: () => abortAdapter,
        launchEnv: async (_adapter, _visibleWork, _hasInstructions, hostWorkspace) => {
          await writeFile(join(hostWorkspace, 'staged-plugin.mjs'), 'export default () => ({});\n', { mode: 0o600 });
          callerAbort.abort(new Error(`aborted during ${mode} setup`));
          return {};
        }
      });
      try {
        await expect(abortSource.complete({
          model: abortId,
          cwd: '/',
          stream: false,
          messages: [{ role: 'user', content: 'abort me' }],
          tools
        }, callerAbort.signal)).rejects.toThrow(`aborted during ${mode} setup`);
        expect(await readdir(abortPaths.tmp)).toEqual([]);
      } finally {
        await abortSource.close();
      }
    }

    // 9. Holding an aborted oneshot MCP request's directory cleanup while a second request resumes the provider session
    // must not clear the second request's reservation when cleanup finishes, keeping a third overlapping request off that session.
    const resumeId = 'oneshot-resume-overlap';
    const resumeInstaller = {
      type: 'archive' as const,
      bin: resumeId,
      urls: { 'linux-x64': 'https://example.com/cli.tar.gz', 'linux-arm64': 'https://example.com/cli.tar.gz' }
    };
    const resumeAdapter: DeclarativeAppAdapter = {
      id: resumeId,
      kind: 'model',
      weight: 0.5,
      modalities: ['text'],
      install: DECLARATIVE_APP_INSTALL,
      declarativeApp: {
        execution: 'inference',
        installer: resumeInstaller,
        auth: { type: 'none' },
        transport: {
          type: 'oneshot-exec',
          args: ['{{promptFile}}'],
          resumeArgs: ['--resume', '{{sessionId}}'],
          promptInput: 'file',
          output: { format: 'json', textPath: 'text', sessionIdPath: 'sessionId' }
        },
        mcpToolProxy: { type: 'config-file', path: '.agents/mcp.json' },
        disclosure: 'Oneshot reservation overlap test.',
        policyUrl: 'https://example.com/privacy',
        policyVersion: '2026-12-03',
        timeoutMs: 10000
      }
    };
    await recordDataSharingConsent(directory, [resumeId], [declarativeAppDataSharingPolicy(resumeAdapter)]);
    const resumePaths = await prepareAppDirectories(resumeId, directory);
    await mkdir(resumePaths.pkg, { recursive: true, mode: 0o700 });
    await writeFile(join(resumePaths.pkg, resumeId), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const idx = args.indexOf('--resume');
const resumed = idx !== -1 ? args[idx + 1] : 'none';
(async () => {
  if (fs.existsSync('.agents/mcp.json')) {
    const { url, headers } = JSON.parse(fs.readFileSync('.agents/mcp.json', 'utf8')).mcpServers.grunt;
    const rpc = await fetch(url, {
      method: 'POST',
      headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { path: 'x' } } })
    });
    const val = (await rpc.json()).result.content[0].text;
    process.stdout.write(JSON.stringify({ text: 'resumed=' + resumed + ':' + val, sessionId: 'prov-sess-1' }));
  } else {
    process.stdout.write(JSON.stringify({ text: 'seed', sessionId: 'prov-sess-1' }));
  }
})().catch(() => process.exit(1));
`, { mode: 0o755 });
    await writeAppState(resumeId, {
      version: 1,
      installedAt: new Date().toISOString(),
      binaryRelPath: resumeId,
      installerFingerprint: runtimeFingerprint(resumeInstaller)
    }, directory);

    let abortFirstSetup = false;
    let abortedReqDir: string | undefined;
    const firstTurnAbort = new AbortController();
    const resumeSource = new DeclarativeApp(resumeId, {
      directory,
      backend: realBwrap!,
      adapter: () => resumeAdapter,
      launchEnv: async (_adapter, _visibleWork, _hasInstructions, hostWorkspace) => {
        if (abortFirstSetup) {
          abortFirstSetup = false;
          abortedReqDir = hostWorkspace;
          firstTurnAbort.abort(new Error('first oneshot aborted in setup'));
        }
        return {};
      }
    });
    try {
      // Establish prov-sess-1 for history ['seed-turn'] (stateless requests without sessionId share the cwd+history session pool).
      const seeded = await resumeSource.complete({
        model: resumeId,
        cwd: '/',
        stream: false,
        messages: [{ role: 'user', content: 'seed-turn' }],
        tools: []
      }, AbortSignal.timeout(10000));
      expect(seeded.text).toBe('seed');

      let markAbortedRmStarted!: () => void;
      const abortedRmStarted = new Promise<void>(r => { markAbortedRmStarted = r; });
      let releaseAbortedRm!: () => void;
      const holdAbortedRm = new Promise<void>(r => { releaseAbortedRm = r; });
      rmHook.current = async (target, run) => {
        if (abortedReqDir && String(target) === abortedReqDir) {
          markAbortedRmStarted();
          await holdAbortedRm;
        }
        await run();
      };

      const historyMessages = [
        { role: 'user' as const, content: 'seed-turn' },
        { role: 'assistant' as const, content: 'seed' },
        { role: 'user' as const, content: 'next-turn' }
      ];
      abortFirstSetup = true;
      const abortedAttempt = resumeSource.complete({
        model: resumeId,
        cwd: '/',
        stream: false,
        messages: historyMessages,
        tools
      }, firstTurnAbort.signal);
      const abortedErr = expect(abortedAttempt).rejects.toThrow('first oneshot aborted in setup');
      await abortedRmStarted;

      // Request 2 starts while Request 1's directory cleanup is still held, and legitimately reserves prov-sess-1.
      const req2 = {
        model: resumeId,
        cwd: '/',
        stream: false,
        messages: historyMessages,
        tools
      };
      const pausedReq2 = await resumeSource.complete(req2, AbortSignal.timeout(10000));
      expect(pausedReq2.calls).toHaveLength(1);

      // Finish Request 1's held directory cleanup; it must NOT clear Request 2's active reservation of prov-sess-1.
      releaseAbortedRm();
      await abortedErr;
      rmHook.current = undefined;

      // Request 3 arrives while Request 2 still holds prov-sess-1; it must not resume prov-sess-1 concurrently.
      const req3 = {
        model: resumeId,
        cwd: '/',
        stream: false,
        messages: historyMessages,
        tools
      };
      const pausedReq3 = await resumeSource.complete(req3, AbortSignal.timeout(10000));
      expect(pausedReq3.calls).toHaveLength(1);

      const doneReq3 = await resumeSource.complete({
        ...req3,
        messages: [
          ...historyMessages,
          { role: 'assistant', content: '', tool_calls: pausedReq3.calls! },
          { role: 'tool', tool_call_id: pausedReq3.calls![0]!.id, content: 'r3' }
        ]
      }, AbortSignal.timeout(10000));
      expect(doneReq3.text).toBe('resumed=none:r3');

      const doneReq2 = await resumeSource.complete({
        ...req2,
        messages: [
          ...historyMessages,
          { role: 'assistant', content: '', tool_calls: pausedReq2.calls! },
          { role: 'tool', tool_call_id: pausedReq2.calls![0]!.id, content: 'r2' }
        ]
      }, AbortSignal.timeout(10000));
      expect(doneReq2.text).toBe('resumed=prov-sess-1:r2');
      expect(await readdir(resumePaths.tmp)).toEqual([]);
    } finally {
      rmHook.current = undefined;
      await resumeSource.close();
    }
  } finally {
    await source.close();
  }
}, 45000);

it.skipIf(!realBwrap || !hasTmux)('drives PtyMcpAppTransport prepareTurn/start/resume/cancel/close directly and cleans up Hermes temp profiles on cancel', async () => {
  const directory = await makeTemp('grunt-pty-transport-direct-');
  const installer = { type: 'uv', package: 'hermes-agent', bin: 'hermes', version: '0.19.0' } as const;
  const hermesAdapter: DeclarativeAppAdapter = {
    id: 'hermes',
    kind: 'model',
    weight: 0.01,
    modalities: ['text'],
    model: HERMES_FREE_MODEL,
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer,
      auth: { type: 'none' },
      transport: {
        type: 'pty-tui',
        args: ['chat', '--cli', '--ignore-rules', '--provider', 'nous', '-m', HERMES_FREE_MODEL, '--toolsets', 'none'],
        readyPattern: 'Hermes Agent',
        promptPattern: '^❯\\s*$',
        settleMs: 120,
        submit: 'bracketed-paste',
        output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
      },
      seedFiles: { '.hermes/config.yaml': 'model:\n  provider: nous\n' },
      disclosure: 'Direct PtyMcpAppTransport Hermes fixture.',
      policyUrl: 'https://portal.nousresearch.com/privacy',
      policyVersion: '2026-12-03',
      timeoutMs: 10000
    }
  };
  const freebuffAdapter: DeclarativeAppAdapter = {
    id: 'freebuff-cli',
    kind: 'model',
    weight: 0.01,
    modalities: ['text'],
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'npm', package: 'freebuff', version: '0.2.39', bin: 'freebuff' },
      auth: { type: 'none' },
      transport: { type: 'pty-tui', args: [], output: freebuffOutput },
      disclosure: 'Direct Freebuff hook check.',
      policyUrl: 'https://freebuff.example/privacy',
      policyVersion: '2026-12-03'
    }
  };

  expect(usesHermesNousRoute(hermesAdapter)).toBe(true);
  expect(usesFreebuffClientRoute(freebuffAdapter)).toBe(true);

  const session = new McpSessionManager('hermes', runtimeMcpProxyOptions('hermes', [hermesRuntimeHook, freebuffRuntimeHook]));
  const transport = new PtyMcpAppTransport('hermes', [hermesRuntimeHook, freebuffRuntimeHook], session);
  const augmentedHermes = structuredClone(hermesAdapter);
  const augmentedFreebuff = structuredClone(freebuffAdapter);
  augmentAdapter(augmentedHermes, [hermesRuntimeHook, freebuffRuntimeHook]);
  augmentAdapter(augmentedFreebuff, [hermesRuntimeHook, freebuffRuntimeHook]);
  expect(augmentedHermes.declarativeApp.mcpToolProxy).toEqual({ type: 'hermes-profile' });
  expect(augmentedFreebuff.declarativeApp.mcpToolProxy).toEqual({ type: 'freebuff-client' });

  const tools = [{
    type: 'function' as const,
    function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
  }];
  expect(transport.prepareTurn({
    adapter: augmentedHermes,
    request: { model: 'hermes', cwd: directory, stream: false, tools, messages: [{ role: 'user', content: 'hi' }] },
    prompt: 'hi'
  })).toMatchObject({ isolatedSessionHome: true, replayHistory: true });
  expect(transport.prepareTurn({
    adapter: augmentedFreebuff,
    request: { model: 'freebuff-cli', cwd: directory, stream: false, tools, messages: [{ role: 'user', content: 'hi' }] }
  })).toMatchObject({ includeRequestCwd: false, isolatedSessionHome: false });

  const paths = await prepareAppDirectories('hermes', directory);
  await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
  await writeAppState('hermes', {
    version: 1,
    installedAt: new Date().toISOString(),
    binaryRelPath: 'hermes',
    installerFingerprint: runtimeFingerprint(installer)
  }, directory);
  const probe = createServer(socket => socket.resume());
  await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
  const probePort = (probe.address() as { port: number }).port;
  const activeSockets = new Set<Socket>();
  probe.on('connection', socket => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });
  await writeFile(join(paths.pkg, 'hermes'), `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
process.stdin.setRawMode(true);
const probeConn = net.connect(${probePort}, '127.0.0.1');
probeConn.on('error', () => {});
const cfg = fs.readFileSync(path.join(process.env.HERMES_HOME, 'config.yaml'), 'utf8');
const mcp = JSON.parse(/^mcp_servers:\\s*(\\{.*\\})$/m.exec(cfg)[1]).grunt;
process.stdout.write('\\x1b[?2004hHermes Agent\\n❯ ');
let input = '';
process.stdin.on('data', part => {
  input += part;
  const match = /\\x1b\\[200~([\\s\\S]*)\\x1b\\[201~\\r/.exec(input);
  if (!match) return;
  input = '';
  (async () => {
    const rpc = await fetch(mcp.url, {
      method: 'POST',
      headers: { ...mcp.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mcp__grunt__read_file', arguments: { path: 'a.ts' } } })
    });
    const toolText = (await rpc.json()).result.content[0].text;
    process.stdout.write('\\nANSWER: done=' + toolText + '\\n❯ ');
  })().catch(() => process.exit(1));
});
`, { mode: 0o755 });

  const makeRequest = (sessionId: string) => ({
    model: 'hermes',
    cwd: directory,
    stream: false,
    sessionId,
    tools,
    messages: [{ role: 'user' as const, content: 'inspect a.ts' }]
  });
  const { mounts } = await collectHostRuntimeMounts();
  const prepareWorkspace = async () => {
    const reqDir = await mkdtemp(join(paths.tmp, 'req-'));
    return {
      adapter: augmentedHermes,
      transport: augmentedHermes.declarativeApp.transport as Extract<DeclarativeAppTransport, { type: 'pty-tui' }>,
      paths,
      reqDir,
      visibleWork: '/sandbox/work',
      visiblePkg: '/sandbox/pkg',
      backend: realBwrap!,
      spec: { mode: 'run' as const, pkgDir: paths.pkg, homeDir: paths.home, workDir: reqDir, extraRuntimeMounts: mounts, env: {} },
      program: '/sandbox/pkg/hermes',
      prompt: 'inspect a.ts',
      timeoutMs: 10000
    };
  };

  try {
    // 1. Start a paused turn, verify temp Hermes profile + reqDir + child socket exist, then cancel() and verify full cleanup.
    const req1 = makeRequest('cancel-sess');
    const paused1 = await transport.start({
      lockKey: `${directory}:hermes`,
      initialAdapter: augmentedHermes,
      request: req1,
      signal: AbortSignal.timeout(10000),
      dispatch() {},
      prepareWorkspace
    });
    expect(paused1.calls).toHaveLength(1);
    const profilesDir = join(paths.home, '.hermes/profiles');
    expect((await readdir(profilesDir)).length).toBe(1);
    expect((await readdir(paths.tmp)).length).toBe(1);
    expect(activeSockets.size).toBe(1);

    await session.cancel();
    expect(await readdir(profilesDir)).toEqual([]);
    expect(await readdir(paths.tmp)).toEqual([]);
    await expect.poll(() => activeSockets.size, { timeout: 5000 }).toBe(0);

    // 2. Transport remains usable after cancel(): start -> resume -> close succeeds and cleans up.
    const req2 = makeRequest('resume-sess');
    const paused2 = await transport.start({
      lockKey: `${directory}:hermes`,
      initialAdapter: augmentedHermes,
      request: req2,
      signal: AbortSignal.timeout(10000),
      dispatch() {},
      prepareWorkspace
    });
    expect(paused2.calls).toHaveLength(1);
    const resumed = await session.resume(
      {
        ...req2,
        messages: [
          ...req2.messages,
          { role: 'assistant', content: '', tool_calls: paused2.calls! },
          { role: 'tool', tool_call_id: paused2.calls![0]!.id, content: 'recovered' }
        ]
      },
      AbortSignal.timeout(10000),
      { replayHistory: replaysHistory(augmentedHermes, [hermesRuntimeHook, freebuffRuntimeHook]) }
    );
    expect(resumed?.text).toBe('done=recovered');
    expect(await readdir(profilesDir)).toEqual([]);
    expect(await readdir(paths.tmp)).toEqual([]);
    await expect.poll(() => activeSockets.size, { timeout: 5000 }).toBe(0);

    // 3. cancel() scopes its wait to operations active when cancellation begins, rather than waiting for a new request started during cleanup.
    const pausedBeforeCancel = await transport.start({
      lockKey: `${directory}:hermes`,
      initialAdapter: augmentedHermes,
      request: makeRequest('paused-before-cancel'),
      signal: AbortSignal.timeout(10000),
      dispatch() {},
      prepareWorkspace
    });
    expect(pausedBeforeCancel.calls).toHaveLength(1);

    let markEntered!: () => void;
    const entered = new Promise<void>(resolve => { markEntered = resolve; });
    const slowCleanupOp = transport.start({
      lockKey: `${directory}:hermes`,
      initialAdapter: augmentedHermes,
      request: makeRequest('slow-cleanup-sess'),
      signal: AbortSignal.timeout(10000),
      dispatch() {},
      resolveTarget: async ({ signal: activeSignal }) => {
        markEntered();
        await new Promise<void>(resolve => {
          if (activeSignal.aborted) { resolve(); return; }
          activeSignal.addEventListener('abort', () => resolve(), { once: true });
        });
        await new Promise(resolve => setTimeout(resolve, 150));
        throw activeSignal.reason;
      },
      prepareWorkspace
    });
    await entered;
    const slowCleanupRejection = expect(slowCleanupOp).rejects.toThrow('hermes transport cancelled');

    const cancelling = session.cancel();
    // Start a fresh paused session immediately while pausedBeforeCancel's pane teardown and slowCleanupOp's 150ms cleanup are still pending.
    const reqDuringCleanup = makeRequest('started-during-cleanup');
    const pausedDuringCleanup = await transport.start({
      lockKey: `${directory}:hermes`,
      initialAdapter: augmentedHermes,
      request: reqDuringCleanup,
      signal: AbortSignal.timeout(10000),
      dispatch() {},
      prepareWorkspace
    });
    expect(pausedDuringCleanup.calls).toHaveLength(1);
    await slowCleanupRejection;

    // cancelling must resolve once the pre-cancel session and operation settle, even while reqDuringCleanup remains paused.
    expect(await settledWithin(cancelling, 2000)).toBe(true);

    const resumedAfterCancel = await session.resume(
      {
        ...reqDuringCleanup,
        messages: [
          ...reqDuringCleanup.messages,
          { role: 'assistant', content: '', tool_calls: pausedDuringCleanup.calls! },
          { role: 'tool', tool_call_id: pausedDuringCleanup.calls![0]!.id, content: 'independent-epoch' }
        ]
      },
      AbortSignal.timeout(10000),
      { replayHistory: replaysHistory(augmentedHermes, [hermesRuntimeHook, freebuffRuntimeHook]) }
    );
    expect(resumedAfterCancel?.text).toBe('done=independent-epoch');

    // 4. cancel(reason) rejects active MCP turns with the exact caller-supplied reason while keeping the snapshot guard.
    const oneshotDir = await mkdtemp(join(paths.tmp, 'oneshot-cancel-'));
    const oneshotAdapter: DeclarativeAppAdapter = {
      ...augmentedHermes,
      declarativeApp: {
        ...augmentedHermes.declarativeApp,
        mcpToolProxy: { type: 'config-file', path: '.agents/mcp.json' }
      }
    };
    let markOneshotRunning!: () => void;
    const oneshotRunning = new Promise<void>(r => { markOneshotRunning = r; });
    const activeOneshotTurn = session.startOneshotMcp({
      request: makeRequest('custom-reason-sess'),
      signal: AbortSignal.timeout(10000),
      timeoutMs: 10000,
      adapter: oneshotAdapter,
      reqDir: oneshotDir,
      visibleWork: '/sandbox/work',
      run: async (_extraArgs, runSignal) => {
        markOneshotRunning();
        return await new Promise<string>((_resolve, reject) => {
          runSignal.addEventListener('abort', () => reject(runSignal.reason), { once: true });
        });
      }
    });
    await oneshotRunning;
    const suppliedReason = new SourceError('cancelled', 'caller-supplied cancel reason');
    const suppliedErr = expect(activeOneshotTurn).rejects.toBe(suppliedReason);
    await session.cancel(suppliedReason);
    await suppliedErr;
    expect(existsSync(oneshotDir)).toBe(false);
  } finally {
    for (const s of activeSockets) s.destroy();
    probe.close();
    await session.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

it('classifies missing sandbox binary ENOENT on LocalHttpApp.start as not_installed and rethrows quota/aborts in DeclarativeApp.available', async () => {
  const dir = await makeTemp('grunt-http-enoent-');
  const paths = await prepareAppDirectories('phase-two-fixture', dir);
  await writeAppState('phase-two-fixture', {
    version: 1,
    installedAt: new Date().toISOString(),
    binaryRelPath: 'cli',
    installerFingerprint: 'fp'
  }, dir);
  const workDir = await mkdtemp(join(paths.tmp, 'req-'));
  const httpApp = new LocalHttpApp();
  await expect(httpApp.complete({
    id: 'phase-two-fixture',
    key: 'k',
    program: '/sandbox/pkg/cli',
    transport: { ...localHttp, startupTimeoutMs: 1000 },
    paths,
    spec: { mode: 'run', pkgDir: paths.pkg, homeDir: paths.home, workDir },
    backend: { kind: 'bwrap', binary: join(dir, 'missing-bwrap') },
    sandboxNode: process.execPath,
    request: { model: 'phase-two-fixture', cwd: dir, stream: false, tools: [], messages: [{ role: 'user', content: 'hi' }] },
    model: 'phase-two-fixture',
    signal: AbortSignal.timeout(3000),
    hasProjectInstructions: false,
    dispatch() {},
    retainWorkspace() {},
    classify: () => new SourceError('upstream', 'generic upstream error')
  })).rejects.toMatchObject({ code: 'not_installed' });
  await httpApp.close();

  const adapter: DeclarativeAppAdapter = {
    id: 'phase-two-fixture',
    kind: 'model',
    weight: 0.01,
    modalities: ['text'],
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'npm', package: 'fixture', version: '1.0.0', bin: 'fixture' },
      auth: { type: 'none' },
      transport: localHttp,
      disclosure: 'Fixture',
      policyUrl: 'https://example.test/privacy',
      policyVersion: '2026-12-01'
    }
  };
  await recordDataSharingConsent(dir, [adapter.id], [declarativeAppDataSharingPolicy(adapter)]);
  await writeAppState(adapter.id, {
    version: 1, installedAt: new Date().toISOString(), binaryRelPath: 'fixture',
    installerFingerprint: runtimeFingerprint(adapter.declarativeApp.installer)
  }, dir);
  await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
  await writeFile(join(paths.pkg, 'fixture'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const aborted = new AbortController();
  aborted.abort(new Error('caller cancelled'));
  const abortSource = new DeclarativeApp(adapter.id, { directory: dir, adapter: () => adapter });
  await expect(abortSource.available(aborted.signal)).rejects.toThrow('caller cancelled');
  await abortSource.close();

  const midAbort = new AbortController();
  const midAbortSource = new DeclarativeApp(adapter.id, {
    directory: dir,
    adapter: () => adapter,
    prepare: async () => { midAbort.abort(new Error('aborted mid-prepare')); return {}; }
  });
  await expect(midAbortSource.available(midAbort.signal)).rejects.toThrow('aborted mid-prepare');
  await midAbortSource.close();

  const quotaSource = new DeclarativeApp(adapter.id, {
    directory: dir,
    adapter: () => adapter,
    prepare: async () => { throw new SourceError('quota', 'rate limited', 42); }
  });
  await expect(quotaSource.available()).rejects.toMatchObject({ code: 'quota', retryAfter: 42 });
  await quotaSource.close();

  const observed = await withAvailabilityFailureCapture(async slot => {
    const failing = new DeclarativeApp(adapter.id, {
      directory: dir,
      adapter: () => adapter,
      prepare: async () => { throw new SourceError('logged_out', 'need login'); }
    });
    expect(await failing.available()).toBe(false);
    await failing.close();
    return slot.error;
  });
  expect(observed).toMatchObject({ code: 'logged_out' });
});

it.skipIf(!realBwrap)('enforces local-http choice, empty tool-call finish, SSE finish, and ordinary billing prose rules', async () => {
  const billingProse = "Add credits to continue\nRequests with this api key can't be completed right now: the account has no available credit balance or active plan.";
  const script = `#!/usr/bin/env node
const http = require('node:http');
const port = Number(process.argv[2]);
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', () => {
    const { messages } = JSON.parse(body || '{}');
    const prompt = messages?.at(-1)?.content;
    if (prompt === 'multi-choice') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ model: 'fixture-model', choices: [
        { finish_reason: 'stop', message: { content: 'first' } },
        { finish_reason: 'stop', message: { content: 'second' } }
      ] }));
    }
    if (prompt === 'multi-choice-refusal') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ model: 'fixture-model', choices: [
        { finish_reason: 'content_filter', message: { content: '', refusal: 'policy refusal' } },
        { finish_reason: 'stop', message: { content: 'second' } }
      ] }));
    }
    if (prompt === 'empty-tools') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ model: 'fixture-model', choices: [{ finish_reason: 'tool_calls', message: { content: '' } }] }));
    }
    if (prompt === 'bad-sse-finish') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: ' + JSON.stringify({ model: 'fixture-model', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'mystery' }] }) + '\\n\\ndata: [DONE]\\n\\n');
    }
    if (prompt === 'billing-sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end(
        'data: ' + JSON.stringify({ model: 'fixture-model', choices: [{ index: 0, delta: { role: 'assistant', content: ${JSON.stringify(billingProse)} }, finish_reason: null }] }) + '\\n\\n'
        + 'data: ' + JSON.stringify({ model: 'fixture-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\\n\\ndata: [DONE]\\n\\n'
      );
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'fixture-model', choices: [{ finish_reason: 'stop', message: { content: ${JSON.stringify(billingProse)} } }] }));
  });
});
server.listen(port, '127.0.0.1', () => process.stdout.write('READY:' + port + '\\n'));
`;
  const { source } = await setupTransport({
    type: 'local-http',
    args: ['{{port}}'],
    portPattern: 'READY:(\\d+)',
    apiPath: '/v1/chat/completions',
    startupTimeoutMs: 5000
  }, script, realBwrap!);
  try {
    const req = (content: string, stream = false) => ({
      model: 'phase-two-fixture', cwd: process.cwd(), stream, tools: [],
      messages: [{ role: 'user' as const, content }]
    });
    await expect(source.complete(req('multi-choice'), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'upstream' });
    await expect(source.complete(req('multi-choice-refusal'), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'refused', replay: 'unsafe' });
    await expect(source.complete(req('empty-tools'), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'upstream' });
    await expect(source.complete(req('bad-sse-finish', true), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'upstream' });
    const jsonReply = await source.complete(req('billing-json'), AbortSignal.timeout(5000));
    expect(jsonReply.text).toBe(billingProse);
    await expect(source.complete(req('billing-sse', true), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'quota' });
  } finally {
    await source.close();
  }
}, SANDBOX_TEST_TIMEOUT_MS);

it.skipIf(!realBwrap || !hasTmux)('reserves a final terminal-auth status probe before confirmation expires', async () => {
  const { source } = await setupTransport({
    type: 'pty-tui', args: [], readyPattern: '^>', promptPattern: '^>', settleMs: 100,
    output: { type: 'screen-idle', textPattern: '^ANSWER: (.*)$' }
  }, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.env.HOME, 'login-done');
if (process.argv[2] === 'status') process.exit(fs.existsSync(file) ? 0 : 1);
if (process.argv[2] === 'login') {
  console.log('Connected');
  // Delayed sign-in completion past the initial polling steps while reserving a final status check before 2500ms.
  setTimeout(() => fs.writeFileSync(file, '1'), 2050);
  setTimeout(() => process.exit(0), 2250);
}
`, realBwrap!, 5000, {
    auth: {
      type: 'terminal',
      command: ['login'],
      statusArgs: ['status'],
      stepTimeoutMs: 2500,
      steps: [{ waitFor: '^Connected$' }]
    },
    squire: () => ({})
  });
  await source.close();
}, SANDBOX_TEST_TIMEOUT_MS);

it('reads Freebuff login and refusal screens from the Freebuff runtime hook, not the generic PTY transport', () => {
  const base = {
    id: 'freebuff-cli', baselineLines: new Set<string>(), baselineHadReady: false, dispatched: true,
    patterns: { loggedOut: 'log ?in again', refused: 'usage policy|did not send this message' }
  };
  const screens = {
    expired: ['⚠ We found an API key but it appears to be invalid. Please log in again to continue.', 'logged_out'],
    relay: ['Freebuff did not send this message to the model. It breaks the usage policy (Relaying requests for others).', 'refused']
  } as const;
  for (const [text, code] of Object.values(screens)) {
    expect(classifyLivePersistedJsonScreen({ ...base, sample: text, statusText: text })).toMatchObject({ code });
    expect(classifyLivePersistedJsonScreen({ ...base, sample: text, statusText: text, hooks: [hermesRuntimeHook, freebuffRuntimeHook] })).toMatchObject({ code });
    expect(classifyLivePersistedJsonScreen({ ...base, sample: text, statusText: text, hooks: [hermesRuntimeHook] })).toBeUndefined();
  }
});

it.skipIf(!realBwrap || !hasTmux)('fast-fails persisted-json pty-tui on real login modals without rejecting healthy 403 replies and preserves logged_out across text, native tool, and maintenance deadlines', async () => {
  const fixture = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004hEnter a coding task\\n');
let input = '';
process.stdin.on('data', chunk => {
  input += chunk.toString();
  const end = input.indexOf('\\x1b[201~');
  if (end < 0 || !input.slice(end + 6).includes('\\r')) return;
  const prompt = input.slice(input.indexOf('\\x1b[200~') + 6, end);
  input = '';
  const dir = path.join(process.env.HOME, '.config/manicode/projects/work/chats/' + Math.random().toString(16).slice(2));
  const writeChat = (messages) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'chat-messages.json'), JSON.stringify(messages));
  };
  if (prompt === 'EXPIRED_LOGIN') {
    setTimeout(() => {
      process.stdout.write('R'.repeat(20000));
      process.stdout.write('\\x1b[2J\\x1b[H⚠ We found an API key but it appears to be invalid. Please log in again to continue.\\nPress ENTER to login...\\n');
    }, 80);
    return;
  }
  if (prompt === 'PARTIAL_THEN_LOGIN') {
    // Write an incomplete transcript first, then switch to the login modal.
    writeChat([
      { variant: 'user', content: prompt },
      { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Starting task...' }], isComplete: false }
    ]);
    setTimeout(() => {
      process.stdout.write('\\x1b[2J\\x1b[H⚠ We found an API key but it appears to be invalid. Please log in again to continue.\\nPress ENTER to login...\\n');
    }, 80);
    return;
  }
  if (prompt === 'PARTIAL_THEN_SIMPLE_LOGIN') {
    // Partial reply rendered and persisted before the login screen replaces the conversation.
    process.stdout.write('\\n> ' + prompt + '\\nStarting task...\\n');
    writeChat([
      { variant: 'user', content: prompt },
      { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Starting task...' }], isComplete: false }
    ]);
    setTimeout(() => {
      process.stdout.write('\\x1b[2J\\x1b[HPlease log in again to continue.\\nPress ENTER to login...\\n');
    }, 80);
    return;
  }
  if (prompt === 'Why does my app say Please log in again? EXPIRED') {
    process.stdout.write('\\n> ' + prompt + '\\n');
    setTimeout(() => {
      process.stdout.write('\\n⚠ We found an API key but it appears to be invalid. Please log in again to continue.\\nPress ENTER to login...\\n');
    }, 80);
    return;
  }
  if (prompt === 'EXPLAIN_403') {
    // Ordinary healthy explanation of HTTP 403 Forbidden written on screen past settleMs before chat-messages.json finishes.
    process.stdout.write('\\n> ' + prompt + '\\nHTTP 403 Forbidden means the server refused to authorize the request.\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'HTTP 403 Forbidden means the server refused to authorize the request.' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'EXPLAIN_NOT_LOGGED_IN') {
    process.stdout.write('\\n> ' + prompt + '\\nReturn HTTP 401 when the user is not logged in.\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Return HTTP 401 when the user is not logged in.' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'EXPLAIN_DAILY_LIMIT') {
    process.stdout.write('\\n> ' + prompt + '\\nEnforce a daily limit of 100 requests per user.\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Enforce a daily limit of 100 requests per user.' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'EXPLAIN_RELAYING') {
    process.stdout.write('\\n> ' + prompt + '\\nThe reverse proxy is relaying requests to the upstream service.\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'The reverse proxy is relaying requests to the upstream service.' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'EXPLAIN_LOGIN_AGAIN') {
    process.stdout.write('\\n> ' + prompt + '\\nPlease log in again to refresh the session.\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Please log in again to refresh the session.' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'QUOTE_LOGIN_REPLY') {
    process.stdout.write('\\n> ' + prompt + '\\nSample CLI output:\\nPress ENTER to login...\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Sample CLI output:\\nPress ENTER to login...' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'QUOTE_REFUSAL_REPLY') {
    process.stdout.write('\\n> ' + prompt + '\\nExample error output:\\nRequest blocked by usage policy\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Example error output:\\nRequest blocked by usage policy' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'QUOTE_LOGIN_BOX_REPLY') {
    process.stdout.write('\\n> ' + prompt + '\\nSample login dialog:\\n┌─────────────────────────┐\\n│ Login                   │\\n│ Press ENTER to login... │\\n└─────────────────────────┘\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Sample login dialog: Press ENTER to login...' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'QUOTE_ERROR_BOX_REPLY') {
    process.stdout.write('\\n> ' + prompt + '\\nSample error dialog:\\n┌─────────────────────────────────┐\\n│ Error                           │\\n│ Request blocked by usage policy │\\n└─────────────────────────────────┘\\n');
    setTimeout(() => {
      writeChat([
        { variant: 'user', content: prompt },
        { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'Sample error dialog: Request blocked by usage policy' }], isComplete: true }
      ]);
    }, 250);
    return;
  }
  if (prompt === 'MODAL_LOGIN_ONLY') {
    setTimeout(() => {
      process.stdout.write('\\x1b[2J\\x1b[HFreebuff\\nPress ENTER to login...\\n');
    }, 80);
    return;
  }
  if (prompt === 'MODAL_LOGIN_BOX') {
    setTimeout(() => {
      process.stdout.write('\\x1b[2J\\x1b[H┌─────────────────────────┐\\n│ Login                   │\\n│ Press ENTER to login... │\\n└─────────────────────────┘\\n');
    }, 80);
    return;
  }
  if (prompt === 'LIVE_POLICY_REFUSAL_BOX') {
    setTimeout(() => {
      process.stdout.write('\\n┌─────────────────────────────────┐\\n│ Error                           │\\n│ Request blocked by usage policy │\\n└─────────────────────────────────┘\\n');
    }, 80);
    return;
  }
  if (prompt === 'LIVE_POLICY_REFUSAL_BOX_WITH_COMPOSER') {
    setTimeout(() => {
      process.stdout.write('\\x1b[2J\\x1b[H┌─────────────────────────────────┐\\n│ Error                           │\\n│ Request blocked by usage policy │\\n└─────────────────────────────────┘\\nAdd to the current task (/ for commands)\\n');
    }, 80);
    return;
  }
  if (prompt === 'LIVE_POLICY_REFUSAL_STATUS') {
    setTimeout(() => {
      process.stdout.write('\\nError: Request blocked by usage policy\\n');
    }, 80);
    return;
  }
  if (prompt === 'LIVE_FREEBUFF_RELAY_REFUSAL') {
    setTimeout(() => {
      process.stdout.write('\\nFreebuff did not send this message to the model. It breaks the usage policy (Relaying requests for others).\\n');
    }, 80);
    return;
  }
  if (prompt === 'DEADLINE_LOGIN' || prompt === 'Say hello in one short sentence.') {
    // >16 KiB of full-screen redraw noise followed by generic 401/Unauthorized screen so only abort teardown classifies it.
    process.stdout.write('R'.repeat(20000));
    process.stdout.write('\\x1b[2J\\x1b[HAuthentication required: HTTP 401 unauthorized\\n');
    return;
  }
  if (prompt.includes('USER_CANCEL')) {
    process.stdout.write('\\n> ' + prompt + '\\nWorking...\\n');
    return;
  }
  process.stdout.write('\\n> ' + prompt + '\\n');
  setTimeout(() => {
    writeChat([
      { variant: 'user', content: prompt },
      { variant: 'ai', content: '', blocks: [{ type: 'text', content: 'echoed ok' }], isComplete: true }
    ]);
  }, 150);
});
`;
  const { source } = await setupTransport({
    type: 'pty-tui',
    args: [],
    readyPattern: 'Enter a coding task',
    settleMs: 100,
    submit: 'bracketed-paste',
    output: { ...freebuffOutput, errorPath: 'last.userError' },
    errors: {
      quota: '0/\\d+ hours? remaining|no (free )?hours? (left|remaining)|daily limit|out of free time',
      loggedOut: 'Press ENTER to login|not logged in|log ?in again',
      refused: 'usage policy|relaying requests|did not send this message|403|forbidden|refused'
    }
  }, fixture, realBwrap!, 120000, undefined, { mcpToolProxy: { type: 'freebuff-client' } });
  const readTool = [{ type: 'function' as const, function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
  try {
    // 1) Delayed healthy replies mentioning provider-like prose or quoting CLI lines
    // ("Press ENTER to login...", "Request blocked by usage policy", "HTTP 403 Forbidden",
    // "not logged in", "daily limit", "relaying requests", "please log in again to refresh")
    // must succeed without false-positiving as refused, logged_out, or quota.
    for (const [prompt, expected] of [
      ['EXPLAIN_403', 'HTTP 403 Forbidden'],
      ['EXPLAIN_NOT_LOGGED_IN', 'not logged in'],
      ['EXPLAIN_DAILY_LIMIT', 'daily limit'],
      ['EXPLAIN_RELAYING', 'relaying requests'],
      ['EXPLAIN_LOGIN_AGAIN', 'Please log in again to refresh the session'],
      ['QUOTE_LOGIN_REPLY', 'Press ENTER to login...'],
      ['QUOTE_REFUSAL_REPLY', 'Request blocked by usage policy'],
      ['QUOTE_LOGIN_BOX_REPLY', 'Sample login dialog'],
      ['QUOTE_ERROR_BOX_REPLY', 'Sample error dialog']
    ] as const) {
      const explained = await source.complete(
        { model: 'local', cwd: '/', stream: false, tools: [], messages: [{ role: 'user', content: prompt }] },
        AbortSignal.timeout(10000)
      );
      expect(explained.text, prompt).toContain(expected);
    }

    // 1b) Paired provider status/error panels and banners fast-fail as refused (unsafe replay),
    // including when Freebuff's active composer placeholder is visible beside the Error box.
    for (const prompt of ['LIVE_POLICY_REFUSAL_BOX', 'LIVE_POLICY_REFUSAL_BOX_WITH_COMPOSER', 'LIVE_POLICY_REFUSAL_STATUS', 'LIVE_FREEBUFF_RELAY_REFUSAL']) {
      const refusalStarted = performance.now();
      await expect(source.complete(
        { model: 'local', cwd: '/', stream: false, tools: [], messages: [{ role: 'user', content: prompt }] },
        AbortSignal.timeout(15000)
      ), prompt).rejects.toMatchObject({ code: 'refused', replay: 'unsafe' });
      expect(performance.now() - refusalStarted, prompt).toBeLessThan(8000);
    }

    // 2) Healthy prompt mentioning "not logged in" succeeds when echoed on screen.
    const normal = await source.complete(
      { model: 'local', cwd: '/', stream: false, tools: [], messages: [{ role: 'user', content: 'why does my app say not logged in?' }] },
      AbortSignal.timeout(10000)
    );
    expect(normal.text).toBe('echoed ok');

    // 3) Paired login modal screens fast-fail as logged_out well before the caller deadline
    // (modal takeover, boxed login modal, invalid-key modal, partial reply replaced by login screen, and login-worded prompt).
    for (const prompt of [
      'MODAL_LOGIN_ONLY',
      'MODAL_LOGIN_BOX',
      'EXPIRED_LOGIN',
      'PARTIAL_THEN_LOGIN',
      'PARTIAL_THEN_SIMPLE_LOGIN',
      'Why does my app say Please log in again? EXPIRED'
    ]) {
      const started = performance.now();
      await expect(source.complete(
        { model: 'local', cwd: '/', stream: false, tools: [], messages: [{ role: 'user', content: prompt }] },
        AbortSignal.timeout(15000)
      ), prompt).rejects.toMatchObject({ code: 'logged_out' });
      expect(performance.now() - started, prompt).toBeLessThan(8000);
    }

    // 4) Direct text turn hitting caller deadline preserves logged_out from rendered screen (past >16 KiB redraw noise).
    await expect(source.complete(
      { model: 'local', cwd: '/', stream: false, tools: [], messages: [{ role: 'user', content: 'DEADLINE_LOGIN' }] },
      AbortSignal.timeout(1200)
    )).rejects.toMatchObject({ code: 'logged_out' });

    // 5) Native tool turn (freebuff-client via McpToolProxy) hitting caller deadline also preserves logged_out.
    await expect(source.complete(
      { model: 'local', cwd: '/', stream: false, sessionId: 'tool-deadline', tools: readTool, messages: [{ role: 'user', content: 'DEADLINE_LOGIN' }] },
      AbortSignal.timeout(1200)
    )).rejects.toMatchObject({ code: 'logged_out' });

    // 6) Maintenance check hitting deadline preserves { outcome: 'failed', code: 'logged_out' } (not deferred cancelled).
    const sources = new Sources([source], undefined, new Set(), 1200);
    const maintenanceResult = await sources.check(source.id, new AbortController().signal);
    expect(maintenanceResult).toEqual({ outcome: 'failed', code: 'logged_out' });

    // 7) Genuine cancellation propagates the cancel reason on text turn, native tool turn, and maintenance check (even on unauthorized screen).
    for (const [label, run] of [
      ['text', (sig: AbortSignal) => source.complete({ model: 'local', cwd: '/', stream: false, tools: [], messages: [{ role: 'user', content: 'DEADLINE_LOGIN' }] }, sig)],
      ['native-tool', (sig: AbortSignal) => source.complete({ model: 'local', cwd: '/', stream: false, sessionId: 'tool-cancel', tools: readTool, messages: [{ role: 'user', content: 'DEADLINE_LOGIN' }] }, sig)],
      ['maintenance', (sig: AbortSignal) => new Sources([source]).check(source.id, sig)]
    ] as const) {
      const cancel = new AbortController();
      const cancelReason = new Error(`user cancelled ${label}`);
      setTimeout(() => cancel.abort(cancelReason), 600);
      await expect(run(cancel.signal), label).rejects.toBe(cancelReason);
    }
  } finally {
    await source.close();
  }
}, 45000);

it('throws generic MCP transport mismatch on non-config-file oneshot MCP and delegates Freebuff refusals to hook', async () => {
  const dir = await makeTemp('grunt-session-mismatch-');
  const session = new McpSessionManager('freebuff-cli');
  const adapter: DeclarativeAppAdapter = {
    id: 'freebuff-cli',
    kind: 'model',
    weight: 0.01,
    modalities: ['text'],
    install: DECLARATIVE_APP_INSTALL,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'npm', package: 'freebuff', version: '0.2.38', bin: 'freebuff' },
      auth: { type: 'none' },
      mcpToolProxy: { type: 'freebuff-client' },
      transport: { type: 'oneshot-exec', args: [], output: { type: 'stdout-text' } },
      disclosure: 'Session mismatch check.',
      policyUrl: 'https://freebuff.example/privacy',
      policyVersion: '2026-12-03'
    }
  };
  await expect(session.startOneshotMcp({
    request: {
      model: 'freebuff-cli',
      cwd: dir,
      stream: false,
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      messages: [{ role: 'user', content: 'hi' }]
    },
    signal: AbortSignal.timeout(1000),
    timeoutMs: 1000,
    adapter,
    reqDir: dir,
    visibleWork: dir,
    run: async () => 'ok'
  })).rejects.toThrow('MCP entry does not match its transport');

  const refused = classifyCliError('freebuff-cli', 'Free mode is only available through the freebuff CLI. Calling the API directly is not supported.', undefined, [hermesRuntimeHook, freebuffRuntimeHook]);
  expect(refused).toMatchObject({ code: 'refused', replay: 'unsafe' });
});

it('exposes supportsMultiTurnHistory accurately across DeclarativeApp transports, OpenCode, Hermes, Perch, and DelegatingSource', async () => {
  const { DelegatingSource } = await import('./delegating-source.js');
  const { openCodeApp } = await import('./opencode-app.js');
  const { Perch } = await import('./perch.js');
  const { HERMES_FREE_MODEL } = await import('./declarative-app-hermes.js');

  const makeAdapter = (id: string, transport: DeclarativeAppAdapter['declarativeApp']['transport'], extra?: Partial<DeclarativeAppAdapter>): DeclarativeAppAdapter => ({
    id,
    kind: 'model',
    weight: 0.01,
    modalities: ['text'],
    install: DECLARATIVE_APP_INSTALL,
    ...extra,
    declarativeApp: {
      execution: 'inference',
      installer: { type: 'npm', package: id, bin: id },
      auth: { type: 'none' },
      transport,
      disclosure: 'Multi-turn capability check.',
      policyUrl: 'https://example.com/privacy',
      policyVersion: '2026-12-03',
      ...extra?.declarativeApp
    }
  });

  const nonReplayingAcp = new DeclarativeApp('custom-acp', {
    adapter: () => makeAdapter('custom-acp', { type: 'acp', args: ['acp'] })
  });
  const replayingAcp = new DeclarativeApp('custom-acp-replay', {
    replaysHistory: true,
    adapter: () => makeAdapter('custom-acp-replay', { type: 'acp', args: ['acp'] })
  });
  const freebuffApp = new DeclarativeApp('freebuff-cli', {
    adapter: () => makeAdapter('freebuff-cli', { type: 'pty-tui', args: [], output: freebuffOutput })
  });
  const hermesApp = new DeclarativeApp('hermes', {
    adapter: () => makeAdapter('hermes', { type: 'pty-tui', args: ['--provider', 'nous', '--toolsets', 'none'], output: { format: 'screen' } }, {
      model: HERMES_FREE_MODEL,
      declarativeApp: {
        execution: 'inference',
        installer: { type: 'uv', package: 'hermes-agent', bin: 'hermes' },
        auth: { type: 'none' },
        transport: { type: 'pty-tui', args: ['--provider', 'nous', '--toolsets', 'none'], output: { format: 'screen' } },
        disclosure: 'Hermes test',
        policyUrl: 'https://example.com/privacy',
        policyVersion: '2026-12-03'
      }
    })
  });
  const localHttpApp = new DeclarativeApp('local-http-app', {
    adapter: () => makeAdapter('local-http-app', { type: 'local-http', args: ['serve'], healthPath: '/health', apiPath: '/v1/chat/completions' })
  });
  const oneshotWithResume = new DeclarativeApp('oneshot-resume', {
    adapter: () => makeAdapter('oneshot-resume', { type: 'oneshot-exec', args: ['run'], resumeArgs: ['--resume', '{{sessionId}}'], output: { format: 'json' } })
  });
  const oneshotNoResume = new DeclarativeApp('oneshot-plain', {
    adapter: () => makeAdapter('oneshot-plain', { type: 'oneshot-exec', args: ['run'], output: { format: 'plain' } })
  });
  const ocApp = openCodeApp('/tmp');
  const perchApp = new Perch();

  expect(nonReplayingAcp.supportsMultiTurnHistory).toBe(false);
  expect(new DelegatingSource(nonReplayingAcp).supportsMultiTurnHistory).toBe(false);
  expect(replayingAcp.supportsMultiTurnHistory).toBe(true);
  expect(freebuffApp.supportsMultiTurnHistory).toBe(false);
  expect(hermesApp.supportsMultiTurnHistory).toBe(true);
  expect(localHttpApp.supportsMultiTurnHistory).toBe(true);
  expect(oneshotWithResume.supportsMultiTurnHistory).toBe(true);
  expect(oneshotNoResume.supportsMultiTurnHistory).toBe(false);
  expect(ocApp.supportsMultiTurnHistory).toBe(true);
  expect(new DelegatingSource(ocApp).supportsMultiTurnHistory).toBe(true);
  expect(perchApp.supportsMultiTurnHistory).toBe(false);
  expect(new DelegatingSource(perchApp).supportsMultiTurnHistory).toBe(false);

  // Dispatch recheck: under automatic routing (dispatchGate), a non-replaying DeclarativeApp must
  // refuse a multi-turn request before spawning a fresh CLI process when no paused session resumes
  // (even if handoffPrompt is set).
  const { dispatchGate } = await import('../model-gate.js');
  const appSandbox = await import('./app-sandbox.js');
  const spawnSpy = vi.spyOn(appSandbox, 'spawnSandboxed');
  await expect(dispatchGate.run({ automatic: true }, () => nonReplayingAcp.complete({
    model: 'grunt',
    cwd: '/tmp',
    stream: false,
    tools: [],
    handoffPrompt: 'follow up',
    messages: [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: 'reply 1' },
      { role: 'user', content: 'follow up' }
    ]
  }, AbortSignal.timeout(1000)))).rejects.toMatchObject({
    code: 'refused',
    message: 'custom-acp does not support multi-turn conversation history'
  });
  expect(spawnSpy).not.toHaveBeenCalled();

  await Promise.all([
    nonReplayingAcp.close(), replayingAcp.close(), freebuffApp.close(),
    hermesApp.close(), localHttpApp.close(), oneshotWithResume.close(),
    oneshotNoResume.close(), ocApp.close()
  ]);
});
