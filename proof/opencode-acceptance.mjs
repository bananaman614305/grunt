import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createReceiptRecorder, instrumentStagedPlugin, receiptText } from './opencode-receipts.mjs';

const run = promisify(execFile);
const source = 'opencode';
const model = 'big-pickle';

async function record(check, status, reply) {
  const lines = [`### ${check} (${status})`, '', ...reply.split('\n').map(line => `    ${line}`), ''];
  const entry = lines.join('\n') + '\n';
  process.stdout.write(entry);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, entry);
}

async function textCheck(endpoint, check, body) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    signal: AbortSignal.timeout(45000),
  });
  const result = await response.json();
  if (!response.ok) {
    const retry = response.headers.get('retry-after');
    await record(check, `HTTP ${response.status}`, `${result.error?.code ?? 'request_failed'}${retry ? ` (Retry-After: ${retry})` : ''}`);
    throw new Error(`${check} failed. Remaining checks stopped.`);
  }
  assert.equal(response.headers.get('x-grunt-source'), source);
  const text = result.output.flatMap(item => item.content ?? [])
    .filter(item => item.type === 'output_text').map(item => item.text).join('');
  await record(check, `HTTP ${response.status}`, text);
  return text;
}

async function codexCheck(codex, cwd, baseUrl, responses, receipts) {
  const provider = 'grunt_acceptance';
  const options = [
    `model_provider="${provider}"`,
    `model_providers.${provider}.name="Grunt"`,
    `model_providers.${provider}.base_url=${JSON.stringify(baseUrl)}`,
    `model_providers.${provider}.wire_api="responses"`,
    `model_providers.${provider}.request_max_retries=0`,
    `model_providers.${provider}.stream_max_retries=0`,
    'web_search="cached"',
  ];
  const execution = run(codex, [
    'exec', '--json', '--ephemeral', '--ignore-user-config', '--sandbox', 'read-only',
    '--disable', 'plugins', '--disable', 'remote_plugin', '--disable', 'api_key_model_discovery',
    '-C', cwd, '-m', source, ...options.flatMap(option => ['-c', option]),
    'Use the client exec_command tool to run cat package.json. Then tell me how to add lodash to this project.',
  ], { timeout: 90000, maxBuffer: 1024 * 1024 });
  execution.child.stdin.end();
  const result = await execution.catch(error => ({ stdout: error.stdout ?? '', error }));
  const items = result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(event => event.type === 'item.completed').map(event => event.item);
  const replyIndex = items.findLastIndex(item => item.type === 'agent_message');
  const reply = items[replyIndex]?.text;
  const readIndex = items.findIndex(item =>
    item.type === 'command_execution' && item.exit_code === 0 && item.command.includes('cat package.json'));
  const readPackage = readIndex !== -1;
  const statuses = responses.map(({ status, retryAfter }) =>
    `HTTP ${status}${status === 429 ? ` (Grunt Retry-After: ${retryAfter ?? 'absent'})` : ''}`).join(', ') || 'no Responses request';
  await record('Codex tool round trip', `${statuses}; ${readPackage ? 'read package.json' : 'package.json read missing'}`,
    [reply ?? 'No final reply.', ...(receipts.length ? receipts : [undefined]).map(receiptText)].join('\n\n'));
  assert.ok(!result.error, 'Codex did not complete the turn');
  assert.ok(readPackage, 'Codex did not read package.json');
  assert.ok(readIndex < replyIndex, 'Codex did not read package.json before answering');
  assert.match(reply ?? '', /\bpnpm add lodash\b/);
  assert.ok(receipts.length >= 2, 'Missing Zen receipts for the Codex tool call or continuation');
}

async function main(packageRoot, codex, mode) {
  assert.ok(packageRoot && codex, 'Usage: node proof/opencode-acceptance.mjs <installed usegrunt directory> <codex executable>');
  const dist = pathToFileURL(resolve(packageRoot, 'dist') + '/');
  const { serve } = createRequire(dist)('@hono/node-server');
  const { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } = await import(new URL('registry.js', dist));
  const { installDeclarativeApp } = await import(new URL('local/app-sandbox.js', dist));
  const adapter = resolveRegistryMigrations(bundledRegistry).adapters.find(entry => entry.id === source);
  assert.ok(isDeclarativeAppAdapter(adapter), 'OpenCode app is missing from the installed Grunt registry');

  const directory = await mkdtemp(join(tmpdir(), 'grunt-opencode-acceptance-'));
  const cwd = join(directory, 'project');
  await run('git', ['init', '--quiet', cwd]);
  await writeFile(join(cwd, 'AGENTS.md'), 'This project uses pnpm. Never suggest npm or yarn commands.\n');
  await writeFile(join(cwd, 'package.json'), '{"name":"opencode-acceptance","private":true,"packageManager":"pnpm@10.34.5"}\n');
  const pnpmRequest = await readFile(new URL('./opencode-acceptance-request.json', import.meta.url));
  // Install without a setup verification prompt. The three checks own all inference in this run.
  const configDir = join(directory, 'config');
  await installDeclarativeApp(source, adapter.declarativeApp.installer, { directory: configDir, signal: AbortSignal.timeout(120000) });
  const recorder = await createReceiptRecorder();
  const appModule = new URL('local/opencode-app.js', dist).href;
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== appModule) return loaded;
      return { ...loaded, source: instrumentStagedPlugin(loaded.source.toString(), recorder.endpoint) };
    },
  });
  let sources, server;
  try {
    const { configure } = await import(new URL('local/source-factory.js', dist));
    const { createLocalApp } = await import(new URL('local/api.js', dist));
    hook.deregister();
    sources = configure({ ...process.env, GRUNT_CONFIG_DIR: configDir, GRUNT_SOURCES: source, GRUNT_OPENCODE_MODEL: model });
    assert.deepEqual(sources.sources.map(entry => entry.id), [source]);
    // Serve the installed inference API without background maintenance probes.
    const appOptions = { cwd, port: 0 };
    const app = createLocalApp(sources, appOptions);
    const responses = [];
    server = serve({ hostname: '127.0.0.1', port: 0, fetch: async request => {
      const response = await app.fetch(request);
      if (request.method === 'POST' && new URL(request.url).pathname === '/v1/responses') {
        responses.push({ status: response.status, retryAfter: response.headers.get('retry-after') });
      }
      return response;
    } });
    if (!server.listening) await once(server, 'listening');
    appOptions.port = server.address().port;
    const api = `http://127.0.0.1:${appOptions.port}/v1`;
    if (mode === '--codex-only') {
      await codexCheck(codex, cwd, api, responses, recorder.receipts);
      return;
    }
    const minimal = await textCheck(`${api}/responses`, 'Minimal Responses request',
      JSON.stringify({ model: source, input: 'Say OK', stream: false }));
    const pnpm = await textCheck(`${api}/responses`, 'Original pnpm request', pnpmRequest);
    responses.length = 0;
    recorder.receipts.length = 0;
    await codexCheck(codex, cwd, api, responses, recorder.receipts);
    assert.match(minimal, /\bOK\b/);
    assert.match(pnpm, /\bpnpm add lodash\b/);
  } finally {
    server?.close();
    await sources?.close();
    recorder.server.close();
  }
}

main(...process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
