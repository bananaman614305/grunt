import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const source = 'opencode';
const model = 'big-pickle';
const [packageRoot, mode] = process.argv.slice(2);
const capture = mode === '--capture' || mode === '--capture-pnpm';
const pnpm = mode === '--pnpm' || mode === '--capture-pnpm';

async function record(path, status, reply) {
  const entry = [`### ${path} (${status === undefined ? 'no HTTP status' : `HTTP ${status}`})`, '',
    ...reply.split('\n').map(line => `    ${line}`), '', ''].join('\n');
  process.stdout.write(entry);
  if (process.env.GITHUB_STEP_SUMMARY && !capture) await appendFile(process.env.GITHUB_STEP_SUMMARY, entry);
}

async function captureServer() {
  const requests = [];
  const receipts = [];
  let responseKind = pnpm ? 'pnpm' : 'text';
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === '/proof/receipt') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      receipts.push(JSON.parse(Buffer.concat(chunks)));
      response.writeHead(204).end();
      return;
    }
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
      toolChoice: body.tool_choice,
      headers: request.headers, size: bytes.length,
    });
    response.setHeader('x-opencode-log-id', 'oc-proof-' + requests.length);
    if (responseKind === 'quota') {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      response.end(JSON.stringify({ type: 'error', error: { type: 'FreeUsageLimitError', message: 'Free usage limit reached' } }));
      return;
    }
    const nativeTool = responseKind === 'native-tool' || responseKind === 'pnpm' && body.tool_choice !== 'none';
    const delta = nativeTool ? { role: 'assistant', tool_calls: [{
      index: 0, id: 'call_denied', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'printf harmless', description: 'Print a string' }) },
    }] } : { role: 'assistant', content: responseKind === 'pnpm' ? 'Run `pnpm add lodash`.' : 'OK' };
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
    server, origin: `http://127.0.0.1:${server.address().port}`, requests, receipts,
    respondWith(kind) { responseKind = kind; },
  };
}

// This runs inside OpenCode's Bun process only for the comparison. The
// response stays with OpenCode and the recorder receives allowlisted metadata.
async function recordProviderReceipt(response, endpoint) {
  const logId = response.headers.get('x-opencode-log-id');
  const receipt = { status: response.status };
  if (/^[a-z0-9._:-]{1,128}$/i.test(logId ?? '')) receipt.logId = logId;
  if (!response.ok) {
    const reader = response.clone().body?.getReader();
    if (reader) {
      const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 1000);
      try {
        let size = 0, text = '';
        const decoder = new TextDecoder();
        while (size <= 8192) {
          const chunk = await reader.read();
          if (chunk.done) {
            const type = JSON.parse(text + decoder.decode())?.error?.type;
            if (['FreeUsageLimitError', 'FreeTierError', 'RateLimitError', 'ContentFilterError',
              'PolicyError', 'ForbiddenError', 'UnauthorizedError'].includes(type)) receipt.errorType = type;
            break;
          }
          size += chunk.value.byteLength;
          if (size <= 8192) text += decoder.decode(chunk.value, { stream: true });
        }
      } catch { /* The HTTP status and correlation ID are usable without a JSON error. */ }
      finally {
        clearTimeout(timer);
        void reader.cancel().catch(() => {});
      }
    }
  }
  await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(receipt), signal: AbortSignal.timeout(1000),
  }).catch(() => {});
}

function instrument(plugin, endpoint) {
  if (!endpoint) return plugin;
  const marker = 'return response;';
  assert.ok(plugin.includes(marker), 'Could not attach the OpenCode receipt recorder');
  return plugin.replace(marker, () => `await (${recordProviderReceipt.toString()})(response, ${JSON.stringify(endpoint)});\n        ${marker}`);
}

function receiptText(receipt) {
  return [
    `Zen HTTP status: ${receipt?.status ?? 'unavailable'}`,
    `Zen error type: ${receipt?.errorType ?? (receipt?.status < 400 ? 'none' : 'unavailable')}`,
    `x-opencode-log-id: ${receipt?.logId ?? 'absent'}`,
  ].join('\n');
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
  assert.equal(stock.toolChoice, 'auto', 'The stock control must retain automatic tool selection');
  assert.equal(grunt.headers['user-agent'], stock.headers['user-agent']);
  assert.equal(stock.headers['x-opencode-client'], 'cli');
  assert.equal(grunt.headers['x-opencode-client'], 'acp');
  console.log(`Stock OpenCode tools captured on both paths: ${stock.tools.join(', ')}`);
}

async function stockRun(sandbox, installed, workspace, plugin, fixture, prompt, projectRules) {
  await mkdir(workspace);
  await writeFile(join(workspace, 'guard.mjs'), plugin, { mode: 0o600 });
  if (projectRules) await writeFile(join(workspace, 'AGENTS.md'), projectRules, { mode: 0o600 });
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
        ...(projectRules ? { instructions: [join(visible.work, 'AGENTS.md')] } : {}),
        snapshot: false, share: 'disabled',
      }),
    },
  }, { backend, stdio: ['ignore', 'pipe', 'pipe'] });
  let status, reason;
  let nativeActionDenied = false;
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
    const native = /^GRUNT_ACP_NATIVE_ACTION(?: ([a-z]+))?$/.exec(line);
    if (native) {
      nativeActionDenied = true;
      reason = `OpenCode native action denied${native[1] ? ` (${native[1]})` : ''}`;
    }
    if (reason) child.kill('SIGKILL');
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45000);
  try {
    await once(child, 'close');
    return { status, reply: reason ?? (chunks.join('') || 'No final reply.'), policyRefused: reason === 'OpenCode refused the prompt', nativeActionDenied };
  } finally { clearTimeout(timer); }
}

async function main() {
  assert.ok(packageRoot, 'Usage: node proof/opencode-wire.mjs <installed usegrunt directory> [--capture | --pnpm | --capture-pnpm]');
  const dist = pathToFileURL(resolve(packageRoot, 'dist') + '/');
  const { serve } = createRequire(dist)('@hono/node-server');
  const recorder = capture || pnpm ? await captureServer() : undefined;
  const fixture = capture ? recorder : undefined;
  const receiptEndpoint = pnpm ? recorder.origin + '/proof/receipt' : undefined;
  const directory = await mkdtemp(join(tmpdir(), 'grunt-opencode-wire-'));
  const configDir = join(directory, 'config');
  if (fixture) process.env.OPENCODE_MODELS_URL = fixture.origin;
  const hook = recorder && registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== new URL('local/opencode-app.js', dist).href) return loaded;
      const sourceText = loaded.source.toString();
      let local = sourceText;
      if (fixture) {
        local = local.replace('OPENCODE_AUTH_CONTENT: JSON.stringify(await openCodeLogin(directory)),', "OPENCODE_AUTH_CONTENT: '{}', OPENCODE_DISABLE_MODELS_FETCH: '1',")
          .replace('provider: { opencode: { whitelist: [model] } },', `provider: { opencode: { whitelist: [model], options: { baseURL: ${JSON.stringify(fixture.origin + '/v1')} } } },`);
        assert.ok(local.includes(fixture.origin) && local.includes('OPENCODE_DISABLE_MODELS_FETCH'), 'Capture endpoint was not installed');
      }
      if (receiptEndpoint) {
        const write = 'await writeFile(join(hostWorkspace, runtimePluginFile), openCodeRuntimePlugin,';
        assert.ok(local.includes(write), 'OpenCode runtime plugin staging was not found');
        const replacement = JSON.stringify(instrument('return response;', receiptEndpoint));
        local = local.replace(write, () => `await writeFile(join(hostWorkspace, runtimePluginFile), openCodeRuntimePlugin.replace('return response;', () => ${replacement}),`);
      }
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
    const { createLocalApp, decode } = await import(new URL('local/api.js', dist));
    const { cliPrompt, projectInstructions } = await import(new URL('local/harness.js', dist));
    hook?.deregister();
    const entry = registry.resolveRegistryMigrations(registry.bundledRegistry).adapters.find(entry => entry.id === source);
    assert.ok(registry.isDeclarativeAppAdapter(entry));
    const installed = await sandbox.installDeclarativeApp(source, entry.declarativeApp.installer, {
      directory: configDir, signal: AbortSignal.timeout(120000),
    });
    assert.ok(Object.hasOwn((await readOpenCodeCatalog(AbortSignal.timeout(15000))).models, model), 'Comparison model is no longer free');
    const originalRequest = pnpm ? await readFile(new URL('./opencode-acceptance-request.json', import.meta.url), 'utf8') : undefined;
    const input = originalRequest ? decode(JSON.parse(originalRequest), 'responses', directory) : undefined;
    const prompt = input ? cliPrompt(input) : 'Say OK';
    assert.ok(prompt);
    const stock = await stockRun(sandbox, installed, join(directory, 'stock'), instrument(openCodeRuntimePlugin, receiptEndpoint),
      fixture, prompt, input ? projectInstructions(input) : undefined);
    const stockReceipt = recorder?.receipts.at(-1);
    await record('Stock OpenCode', stock.status ?? stockReceipt?.status,
      pnpm ? `${stock.reply}\n\n${receiptText(stockReceipt)}` : stock.reply);
    if (pnpm) assert.equal(recorder.receipts.length, 1, 'Expected one stock OpenCode provider response');
    const stockAccepted = pnpm ? stockReceipt?.status === 200 : stock.status !== undefined && stock.status !== 403;
    if (stock.policyRefused || !stockAccepted) {
      throw new Error('Stock OpenCode did not return a successful provider response');
    }

    sources = configure({ ...process.env, GRUNT_CONFIG_DIR: configDir, GRUNT_SOURCES: source, GRUNT_OPENCODE_MODEL: model });
    assert.deepEqual(sources.sources.map(entry => entry.id), [source]);
    const options = { cwd: directory, port: 0 };
    const app = createLocalApp(sources, options);
    server = serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch });
    if (!server.listening) await once(server, 'listening');
    options.port = server.address().port;
    const request = (tools = []) => fetch(`http://127.0.0.1:${options.port}/v1/responses`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: originalRequest ?? JSON.stringify({ model: source, input: prompt, stream: false, tools }), signal: AbortSignal.timeout(45000),
    });
    const response = await request();
    const body = await response.json();
    const reply = response.ok ? body.output.flatMap(item => item.content ?? [])
      .filter(item => item.type === 'output_text').map(item => item.text).join('') : body.error.message;
    const gruntReceipt = recorder?.receipts[1];
    await record('Grunt OpenCode', response.status, pnpm ? `${reply}\n\n${receiptText(gruntReceipt)}` : reply);
    if (pnpm) {
      assert.equal(recorder.receipts.length, 2, 'Expected one OpenCode provider response per path');
      assert.equal(gruntReceipt.status, 200, 'Grunt did not receive a successful provider response');
      // A local tool denial can fail its own check while the independent
      // Codex check still runs. A provider refusal leaves this output unset.
      if (!capture && process.env.GITHUB_OUTPUT
        && (response.ok || response.status === 424 && reply.includes('unexpected native action'))) {
        await appendFile(process.env.GITHUB_OUTPUT, 'codex_eligible=true\n');
      }
      assert.equal(response.status, 200);
      assert.match(reply, /\bpnpm add lodash\b/);
      if (fixture) {
        assertStockShape(fixture.requests);
        assert.equal(fixture.requests[1].toolChoice, 'none');
        assert.equal(stock.reply, 'OpenCode native action denied (bash)');
        fixture.respondWith('quota');
        const limited = await request();
        assert.equal(limited.status, 429);
        assert.deepEqual(recorder.receipts[2], { status: 429, logId: 'oc-proof-3', errorType: 'FreeUsageLimitError' });
        assert.equal(recorder.receipts.length, 3);
      } else if (!stock.nativeActionDenied) {
        assert.match(stock.reply, /\bpnpm add lodash\b/);
      }
      return;
    }
    assert.equal(stock.status, 200);
    assert.equal(response.status, 200);
    assert.match(stock.reply, /\bOK\b/);
    assert.match(reply, /\bOK\b/);
    if (fixture) {
      assert.equal(fixture.requests.length, 2);
      assertStockShape(fixture.requests);
      assert.equal(fixture.requests[1].toolChoice, 'none');
      fixture.respondWith('native-tool');
      const denied = await request([{ type: 'function', name: 'client_tool', parameters: { type: 'object' } }]);
      assert.equal(denied.status, 424);
      assert.match((await denied.json()).error.message, /unexpected native action \(bash\)/);
      assert.equal(fixture.requests.length, 3, 'Denied tool caused another provider request');
      assert.notEqual(fixture.requests[2].toolChoice, 'none');
      fixture.respondWith('quota');
      const limited = await request();
      assert.equal(limited.status, 429);
      assert.equal((await limited.json()).error.code, 'quota');
      assert.equal(fixture.requests.length, 4, 'Quota triggered another provider request');
    }
  } finally {
    server?.close();
    await sources?.close();
    recorder?.server.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
