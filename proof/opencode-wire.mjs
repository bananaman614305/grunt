import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const source = 'opencode';
const model = 'big-pickle';
const prompt = 'Say OK';
const [packageRoot, mode] = process.argv.slice(2);
const capture = mode === '--capture';

async function record(path, status, reply) {
  const entry = [`### ${path} (${status === undefined ? 'no HTTP status' : `HTTP ${status}`})`, '',
    ...reply.split('\n').map(line => `    ${line}`), '', ''].join('\n');
  process.stdout.write(entry);
  if (process.env.GITHUB_STEP_SUMMARY && !capture) await appendFile(process.env.GITHUB_STEP_SUMMARY, entry);
}

async function captureServer() {
  const requests = [];
  let responseKind = 'text';
  const server = createServer(async (request, response) => {
    if (request.url === '/api.json') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ opencode: { models: { [model]: {
        id: model, cost: { input: 0, output: 0 }, limit: { context: 200000 },
      } } } }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const body = JSON.parse(bytes);
    requests.push({
      system: body.messages.find(message => message.role === 'system')?.content,
      tools: (body.tools ?? []).map(tool => tool.function.name).sort(),
      headers: request.headers, size: bytes.length,
    });
    if (responseKind === 'quota') {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      response.end(JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }));
      return;
    }
    const nativeTool = responseKind === 'native-tool';
    const delta = nativeTool ? { role: 'assistant', tool_calls: [{
      index: 0, id: 'call_denied', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'printf harmless', description: 'Print a string' }) },
    }] } : { role: 'assistant', content: 'OK' };
    const base = { id: 'wire-proof', object: 'chat.completion.chunk', created: 0, model };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: nativeTool ? 'tool_calls' : 'stop' },
    ]) response.write('data: ' + JSON.stringify({ ...base, choices: [choice] }) + '\n\n');
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    server, origin: `http://127.0.0.1:${server.address().port}`, requests,
    respondWith(kind) { responseKind = kind; },
  };
}

function assertStockShape([stock, grunt]) {
  assert.ok(stock && grunt, 'Expected one capture from each OpenCode path');
  for (const request of [stock, grunt]) {
    assert.match(request.system, /^You are opencode, an interactive CLI tool/i);
    assert.equal(Number(request.headers['content-length']), request.size);
    assert.match(request.headers['user-agent'], /^opencode\//);
    assert.ok(request.headers['x-opencode-request']);
    assert.ok(request.headers['x-opencode-session-id']);
    assert.equal(request.headers['transfer-encoding'], undefined);
    assert.equal(request.headers['sec-fetch-mode'], undefined);
    assert.equal(request.headers['accept-language'], undefined);
  }
  assert.ok(stock.tools.includes('bash') && stock.tools.includes('read'), 'Stock tools were absent from the control');
  assert.deepEqual(grunt.tools, stock.tools);
  assert.equal(grunt.headers['user-agent'], stock.headers['user-agent']);
  assert.equal(stock.headers['x-opencode-client'], 'cli');
  assert.equal(grunt.headers['x-opencode-client'], 'acp');
  console.log(`Stock OpenCode tools captured on both paths: ${stock.tools.join(', ')}`);
}

async function stockRun(sandbox, installed, workspace, plugin, fixture) {
  await mkdir(workspace);
  await writeFile(join(workspace, 'guard.mjs'), plugin, { mode: 0o600 });
  const backend = await sandbox.requireSandboxBackend();
  const visible = sandbox.sandboxPathsFor(backend, installed.paths.pkg, workspace);
  const selected = `opencode/${model}`;
  const binary = join(visible.pkg, installed.state.binaryRelPath);
  const child = await sandbox.spawnSandboxed(binary, ['run', '--format', 'json', '-m', selected, prompt], {
    mode: 'run', pkgDir: installed.paths.pkg, workDir: workspace,
    env: {
      HOME: visible.work,
      XDG_CONFIG_HOME: join(visible.work, 'config'),
      XDG_DATA_HOME: join(visible.work, 'data'),
      XDG_STATE_HOME: join(visible.work, 'state'),
      OPENCODE_DB: ':memory:',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_AUTOCOMPACT: '1',
      ...(fixture ? { OPENCODE_DISABLE_MODELS_FETCH: '1' } : {}),
      npm_config_offline: 'true',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        model: selected, small_model: selected, enabled_providers: [source],
        provider: { opencode: { whitelist: [model], ...(fixture ? { options: { baseURL: fixture.origin + '/v1' } } : {}) } },
        agent: { title: { disable: true } },
        plugin: [join(visible.work, 'guard.mjs')],
        snapshot: false, share: 'disabled',
      }),
    },
  }, { backend, stdio: ['ignore', 'pipe', 'pipe'] });
  let status, reason;
  const chunks = [];
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const event = JSON.parse(line);
      if (event.type === 'text') chunks.push(event.part.text);
    } catch { /* Ignore output outside OpenCode's JSON event stream. */ }
  });
  createInterface({ input: child.stderr }).on('line', line => {
    const http = /^GRUNT_ACP_HTTP_(\d{3})(?: (.*))?$/.exec(line);
    if (http) status = Number(http[1]);
    if (http && status >= 400) reason = status === 429 ? `quota (Retry-After: ${http[2] || 'absent'})` : 'OpenCode HTTP error';
    if (line === 'GRUNT_ACP_POLICY_REFUSAL') reason = 'OpenCode refused the prompt';
    if (line === 'GRUNT_ACP_PROVIDER_ERROR') reason = 'OpenCode provider error';
    if (line === 'GRUNT_ACP_NATIVE_ACTION') reason = 'OpenCode native action denied';
    if (reason) child.kill('SIGKILL');
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
  try {
    await once(child, 'close');
    return { status, reply: reason ?? (chunks.join('') || 'No final reply.') };
  } finally { clearTimeout(timer); }
}

async function main() {
  assert.ok(packageRoot, 'Usage: node proof/opencode-wire.mjs <installed usegrunt directory> [--capture]');
  const dist = pathToFileURL(resolve(packageRoot, 'dist') + '/');
  const { serve } = createRequire(dist)('@hono/node-server');
  const fixture = capture ? await captureServer() : undefined;
  const directory = await mkdtemp(join(tmpdir(), 'grunt-opencode-wire-'));
  const configDir = join(directory, 'config');
  if (fixture) process.env.OPENCODE_MODELS_URL = fixture.origin;
  const hook = fixture && registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== new URL('local/opencode-app.js', dist).href) return loaded;
      const sourceText = loaded.source.toString();
      const local = sourceText.replace('OPENCODE_AUTH_CONTENT: JSON.stringify(await openCodeLogin(directory)),', "OPENCODE_AUTH_CONTENT: '{}', OPENCODE_DISABLE_MODELS_FETCH: '1',")
        .replace('provider: { opencode: { whitelist: [model] } },', `provider: { opencode: { whitelist: [model], options: { baseURL: ${JSON.stringify(fixture.origin + '/v1')} } } },`);
      assert.ok(local.includes(fixture.origin) && local.includes('OPENCODE_DISABLE_MODELS_FETCH'), 'Capture endpoint was not installed');
      return { ...loaded, source: local };
    },
  });
  let sources, server;
  try {
    const registry = await import(new URL('registry.js', dist));
    const sandbox = await import(new URL('local/app-sandbox.js', dist));
    const { openCodeRuntimePlugin } = await import(new URL('local/opencode-app.js', dist));
    const { readOpenCodeCatalog } = await import(new URL('local/opencode-catalog.js', dist));
    const { configure } = await import(new URL('local/source-factory.js', dist));
    const { createLocalApp } = await import(new URL('local/api.js', dist));
    hook?.deregister();
    const entry = registry.resolveRegistryMigrations(registry.bundledRegistry).adapters.find(entry => entry.id === source);
    assert.ok(registry.isDeclarativeAppAdapter(entry));
    const installed = await sandbox.installDeclarativeApp(source, entry.declarativeApp.installer, {
      directory: configDir, signal: AbortSignal.timeout(120000),
    });
    assert.ok(Object.hasOwn((await readOpenCodeCatalog(AbortSignal.timeout(15000))).models, model), 'Comparison model is no longer free');
    const stock = await stockRun(sandbox, installed, join(directory, 'stock'), openCodeRuntimePlugin, fixture);
    await record('Stock OpenCode', stock.status, stock.reply);
    if (stock.status === undefined || stock.status === 403) throw new Error('Stock OpenCode did not authorize a live comparison');

    sources = configure({ ...process.env, GRUNT_CONFIG_DIR: configDir, GRUNT_SOURCES: source, GRUNT_OPENCODE_MODEL: model });
    assert.deepEqual(sources.sources.map(entry => entry.id), [source]);
    const options = { cwd: directory, port: 0 };
    const app = createLocalApp(sources, options);
    server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    if (!server.listening) await once(server, 'listening');
    options.port = server.address().port;
    const request = (tools = []) => fetch(`http://127.0.0.1:${options.port}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: source, input: prompt, stream: false, tools }), signal: AbortSignal.timeout(45000),
    });
    const response = await request();
    const body = await response.json();
    const reply = response.ok ? body.output.flatMap(item => item.content ?? [])
      .filter(item => item.type === 'output_text').map(item => item.text).join('') : body.error.message;
    await record('Grunt OpenCode', response.status, reply);
    assert.equal(stock.status, 200);
    assert.equal(response.status, 200);
    assert.match(stock.reply, /\bOK\b/);
    assert.match(reply, /\bOK\b/);
    if (fixture) {
      assert.equal(fixture.requests.length, 2);
      assertStockShape(fixture.requests);
      fixture.respondWith('native-tool');
      const denied = await request([{ type: 'function', name: 'client_tool', parameters: { type: 'object' } }]);
      assert.equal(denied.status, 424);
      assert.match((await denied.json()).error.message, /unexpected native action/);
      assert.equal(fixture.requests.length, 3, 'Denied tool caused another provider request');
      fixture.respondWith('quota');
      const limited = await request();
      assert.equal(limited.status, 429);
      assert.equal((await limited.json()).error.code, 'quota');
      assert.equal(fixture.requests.length, 4, 'Quota triggered another provider request');
    }
  } finally {
    server?.close();
    await sources?.close();
    fixture?.server.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
