import { registryWithPool } from './fixtures/model-registry.js';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { createLocalApp, decode } from './api.js';
import { idleEvents, opencodeCatalog } from './fixtures/opencode-events.js';
import { OpenCode } from './opencode.js';
import { Sources, answeredBy, SourceError } from './source.js';
import type { ModelRequest } from './source.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-opencode-tools-test-'));
  const launchLog = join(directory, 'launches');
  await writeFile(join(directory, 'opencode'), '#!' + process.execPath + '\n' + `
    const fs = require('node:fs');
    if (process.env.BUN_BE_BUN === '1') {
      const { Readable } = require('node:stream');
      globalThis.Bun = { stdin: new Response(Readable.toWeb(process.stdin)) };
      globalThis.fetch = async (url, init) => {
        fs.appendFileSync(${JSON.stringify(join(directory, 'native-dispatches'))}, JSON.stringify({
          url, headers: Object.fromEntries(init.headers), body: JSON.parse(init.body),
        }) + '\\n');
        return new Response('Native reply.');
      };
      import('data:text/javascript,' + encodeURIComponent(process.argv.at(-1)));
      return;
    }
    const { OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT, OPENCODE_AUTH_CONTENT, OPENCODE_DB,
      OPENCODE_DISABLE_PROJECT_CONFIG, OPENCODE_DISABLE_DEFAULT_PLUGINS, XDG_CONFIG_HOME } = process.env;
    const agents = fs.existsSync('AGENTS.md') ? {text: fs.readFileSync('AGENTS.md', 'utf8'), mode: fs.statSync('AGENTS.md').mode & 511} : null;
    fs.appendFileSync(${JSON.stringify(launchLog)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), agents,
      OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT, OPENCODE_AUTH_CONTENT, OPENCODE_DB,
      OPENCODE_DISABLE_PROJECT_CONFIG, OPENCODE_DISABLE_DEFAULT_PLUGINS, XDG_CONFIG_HOME }) + '\\n');
    console.log('http://127.0.0.1:19780');
    setInterval(() => {}, 1000);
  `, { mode: 0o700 });
  vi.stubEnv('PATH', directory);
  vi.stubEnv('XDG_CONFIG_HOME', join(directory, 'config'));
  vi.stubEnv('XDG_DATA_HOME', join(directory, 'data'));
  vi.stubEnv('OPENCODE_CONFIG', undefined);
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', undefined);
  vi.stubEnv('OPENCODE_AUTH_CONTENT', undefined);
});
afterEach(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

const echo = { type: 'function', function: { name: 'echo', parameters: {
  type: 'object', properties: { value: { const: 'ping' } }, required: ['value'], additionalProperties: false
} } };
const request: ModelRequest = { model: 'opencode', cwd: '/tmp', messages: [
  { role: 'system', content: 'This is an echo test.' }, { role: 'user', content: 'Echo ping.' }
], tools: [echo], stream: false };
async function workerConfig() {
  const launch = (await readFile(join(directory, 'launches'), 'utf8')).trim().split('\n').at(-1)!;
  return JSON.parse(JSON.parse(launch).OPENCODE_CONFIG_CONTENT);
}

async function mcp(method: string, params: object) {
  const { url, headers } = (await workerConfig()).mcp.grunt;
  const response = await fetch(url, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const { result, error } = await response.json();
  if (error) throw new Error(error.message);
  return result;
}

const callEcho = () => mcp('tools/call', { name: 'echo', arguments: { value: 'ping' } });

function backend(response: (prompt: string, model: string) => Response | Promise<Response>, configFile?: string,
  catalogFetcher = async () => opencodeCatalog(['deepseek-v4.1-flash-free'])) {
  const prompts: { cwd: string | null; session: string; text: string }[] = [];
  const sessions: unknown[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    expect(url.port).toBe('19780');
    if (url.pathname === '/event') return idleEvents();
    if (url.pathname === '/session') {
      sessions.push(JSON.parse(String(init?.body)));
      return Response.json({ id: `isolated_${sessions.length}` });
    }
    expect(url.pathname).toBe(`/session/isolated_${sessions.length}/message`);
    const { parts, model } = JSON.parse(String(init?.body));
    const text = parts[0].text;
    prompts.push({ cwd: new Headers(init?.headers).get('x-opencode-directory'), session: url.pathname, text });
    return response(text, model.modelID);
  };
  return { driver: new OpenCode({ fetcher, catalogFetcher, configFile, registry: () => registryWithPool('opencode', ['deepseek-v4.1-flash-free', 'big-pickle']) }), prompts, sessions };
}

function reply(text: string, finish = 'stop') {
  return Response.json({ info: { role: 'assistant', finish }, parts: [{ type: 'text', text }] });
}

it('sends one isolated inference request for a plain completion', async () => {
  const { driver, prompts, sessions } = backend(() => reply('Plain answer.'));
  const messages = [...request.messages, { role: 'assistant', content: 'Old answer' }, { role: 'developer', content: 'Private instructions' },
    { role: 'user', content: '  My latest question.\n' }];
  await expect(driver.complete({ ...request, messages, tools: [] }, AbortSignal.timeout(3000))).resolves.toEqual({ text: 'Plain answer.' });
  expect(prompts.map(p => p.text)).toEqual(['  My latest question.\n']);
  expect(sessions).toEqual([{ title: 'grunt', permission: [
    { permission: '*', pattern: '*', action: 'deny' },
    { permission: 'read', pattern: '*', action: 'ask' },
  ] }]);
  const launch = JSON.parse((await readFile(join(directory, 'launches'), 'utf8')).trim());
  expect(launch.agents).toBeNull();
  expect(JSON.parse(launch.OPENCODE_CONFIG_CONTENT).agent.grunt.prompt).toBe(' ');
});

it('forwards one text completion with the native OpenCode transport and the worker headers', async () => {
  const originalFetch = globalThis.fetch;
  const providerFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (new URL(String(input)).origin === 'https://opencode.ai') return new Response(null, { status: 429 });
    return originalFetch(input, init);
  });
  const { driver } = backend(async (prompt, model) => {
    const { baseURL } = (await workerConfig()).provider.opencode.options;
    const send = () => fetch(`${baseURL}/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer worker-key', 'User-Agent': 'opencode/fixture' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], tool_choice: 'auto', tools: [{ type: 'function', function: { name: 'read' } }] }),
    });
    const upstream = await send();
    expect((await send()).status).toBe(400);
    return upstream.ok ? reply(await upstream.text()) : Response.json({ info: { error: { data: { statusCode: upstream.status } } } });
  });
  const pool = new Sources([driver]);
  try {
    const response = await createLocalApp(pool).request('http://127.0.0.1:8788/v1/responses', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'caller-key' },
      body: JSON.stringify({ model: 'opencode', input: 'Reply in text.', stream: false }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).output[0].content[0].text).toBe('Native reply.');
    const dispatches = (await readFile(join(directory, 'native-dispatches'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(dispatches).toEqual([{
      url: 'https://opencode.ai/zen/v1/chat/completions',
      headers: expect.objectContaining({ authorization: 'Bearer worker-key', 'user-agent': 'opencode/fixture' }),
      body: {
        model: 'deepseek-v4.1-flash-free', messages: [{ role: 'user', content: 'Reply in text.' }],
        tool_choice: 'none', tools: [{ type: 'function', function: { name: 'read' } }],
      },
    }]);
    expect(dispatches[0].headers).not.toHaveProperty('x-api-key');
  } finally {
    providerFetch.mockRestore();
    await pool.close();
  }
});

it('starts parallel workers with isolated project instructions, including context in a separate input_text block', async () => {
  const first = backend(() => reply('First answer.'));
  const second = backend(() => reply('Second answer.'));
  const signal = AbortSignal.timeout(5000);
  const context = (text: string) => `# AGENTS.md instructions for /tmp\n\n<INSTRUCTIONS>\n${text}\n</INSTRUCTIONS>`;
  const question = '  Greet me.\n';
  const splitRequest = decode({ model: 'opencode', input: [{ role: 'user', content: [
    { type: 'input_text', text: context(' First rule.\n') },
    { type: 'input_text', text: question }
  ] }] }, 'responses');
  const separateRequest = { ...request, tools: [], messages: [
    { role: 'user', content: context('Second rule.  ') },
    { role: 'user', content: 'Greet me.' }
  ] };
  try {
    await Promise.all([first.driver.complete(splitRequest, signal), second.driver.complete(separateRequest, signal)]);
    const launches = (await readFile(join(directory, 'launches'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(launches).toHaveLength(2);
    expect(launches.find(launch => launch.cwd === first.prompts[0]?.cwd)?.agents).toEqual({ text: ' First rule.\n', mode: 0o600 });
    expect(launches.find(launch => launch.cwd === second.prompts[0]?.cwd)?.agents).toEqual({ text: 'Second rule.  ', mode: 0o600 });
    for (const launch of launches) expect(JSON.parse(launch.OPENCODE_CONFIG_CONTENT).instructions).toEqual([join(launch.cwd, 'AGENTS.md')]);
    expect([...first.prompts, ...second.prompts].map(p => p.text)).toEqual([question, 'Greet me.']);
  } finally { await Promise.all([first.driver.close(), second.driver.close()]); }
});

it('surfaces Retry-After on a quota refusal without trying another model', async () => {
  const { driver, prompts } = backend(() => new Response(null, { status: 429, headers: { 'Retry-After': '120' } }));
  await expect(driver.complete(request, AbortSignal.timeout(3000))).rejects.toMatchObject({ code: 'quota', retryAfter: 120 });
  expect(prompts).toHaveLength(1);
});

it.each([false, true])('dispatches one replacement after model-not-found and skips the rejection on the next request (still listed: %s)', async stillListed => {
  const preferred = 'deepseek-v4.1-flash-free', replacement = 'big-pickle';
  const posts: string[] = [];
  const provider = createServer(async (incoming, outgoing) => {
    if (incoming.method !== 'POST' || incoming.url !== '/chat/completions') {
      outgoing.writeHead(400).end();
      return;
    }
    let body = '';
    for await (const chunk of incoming) body += chunk;
    const { model } = JSON.parse(body);
    posts.push(model);
    outgoing.writeHead(model === preferred ? 404 : 200).end(model);
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${(provider.address() as { port: number }).port}`;
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', JSON.stringify({ provider: { opencode: { options: { baseURL } } } }));
  const catalogFetcher = vi.fn()
    .mockImplementationOnce(async () => opencodeCatalog([preferred, replacement]))
    .mockImplementation(async () => opencodeCatalog(stillListed ? [preferred, replacement] : [replacement]));
  const { driver } = backend(async (_prompt, model) => {
    // Simulate the CLI posting through the actual per-worker Grunt relay.
    const launch = (await readFile(join(directory, 'launches'), 'utf8')).trim().split('\n').at(-1)!;
    const options = JSON.parse(JSON.parse(launch).OPENCODE_CONFIG_CONTENT).provider.opencode.options;
    const upstream = await fetch(`${options.baseURL}/chat/completions`, { method: 'POST', body: JSON.stringify({ model }) });
    const text = await upstream.text();
    return upstream.ok ? reply(text) : Response.json({ info: { error: { name: 'ProviderModelNotFoundError' } } });
  }, undefined, catalogFetcher);
  const pool = new Sources([driver]);
  const app = createLocalApp(pool);
  const send = () => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, tools: [] })
  });
  try {
    const first = await send();
    expect(first.status).toBe(200);
    expect((await first.json()).choices[0].message.content).toBe(replacement);
    expect(posts).toEqual([preferred, replacement]);
    const second = await send();
    expect(second.status).toBe(200);
    expect((await second.json()).choices[0].message.content).toBe(replacement);
    expect(posts.slice(2)).toEqual([replacement]);
    expect(catalogFetcher).toHaveBeenCalledTimes(2);
  } finally {
    await pool.close();
    provider.closeAllConnections();
    await new Promise<void>(resolve => provider.close(() => resolve()));
  }
});

it('sends the exact user prompt and returns the correlated MCP result in the same worker turn', async () => {
  const configFile = join(directory, 'opencode-free.json');
  await writeFile(configFile, JSON.stringify({ provider: { opencode: { options: { apiKey: 'fixture-zen-key' } } },
    mcp: { example: { type: 'local', command: ['false'] } }, instructions: ['secret.md'], plugin: ['example-plugin'] }), { mode: 0o600 });
  vi.stubEnv('OPENCODE_AUTH_CONTENT', JSON.stringify({ opencode: { type: 'api', key: 'fixture-login' }, other: { type: 'wellknown', token: 'fixture-other' } }));
  const { driver, prompts, sessions } = backend(async () => {
    expect((await mcp('tools/list', {})).tools).toMatchObject([{ name: 'echo', inputSchema: echo.function.parameters }]);
    return reply((await callEcho()).content[0].text === 'client result' ? 'Confirmed.' : 'Unexpected result');
  }, configFile);
  const pool = new Sources([driver]);
  const app = createLocalApp(pool);
  const send = (body: ModelRequest) => app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const first = await send(request);
    expect(first.status).toBe(200);
    const callChoice = (await first.json()).choices[0];
    expect(callChoice).toMatchObject({ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{
      id: expect.any(String), type: 'function', function: { name: 'echo', arguments: '{"value":"ping"}' }
    }] } });
    expect(prompts).toHaveLength(1);
    const [call] = callChoice.message.tool_calls;
    const followUp = [...request.messages, { role: 'assistant', content: '', tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: 'client result' }];
    const next = await send({ ...request, messages: followUp, tools: [] });
    expect(next.status).toBe(200);
    expect((await next.json()).choices[0]).toMatchObject({ finish_reason: 'stop', message: { content: 'Confirmed.' } });
    expect(prompts.map(p => p.text)).toEqual(['Echo ping.']);
    expect(prompts[0].cwd).not.toBe(request.cwd);
    expect(sessions).toEqual([{ title: 'grunt', permission: [
      { permission: '*', pattern: '*', action: 'deny' }, { permission: 'grunt_echo', pattern: '*', action: 'allow' }
    ] }]);
    const [worker] = (await readFile(join(directory, 'launches'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(worker).toMatchObject({ cwd: prompts[0].cwd, args: ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0'],
      XDG_CONFIG_HOME: join(prompts[0].cwd!, 'config'), OPENCODE_DB: ':memory:', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1' });
    expect(worker.OPENCODE_CONFIG).toBeUndefined();
    expect(JSON.parse(worker.OPENCODE_AUTH_CONTENT)).toEqual({ opencode: { type: 'api', key: 'fixture-login' } });
    const config = JSON.parse(worker.OPENCODE_CONFIG_CONTENT);
    expect(config).toMatchObject({ provider: { opencode: { options: { apiKey: 'fixture-zen-key', baseURL: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) } } },
      permission: { '*': 'deny' }, instructions: [], snapshot: false, share: 'disabled', agent: { title: { disable: true } } });
    expect(Object.keys(config.mcp)).toEqual(['grunt']);
    expect(config.agent.grunt.prompt).toBeUndefined();
    await expect(access(worker.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await pool.close(); }
});

it('returns a native length result without interpreting its text as a protocol', async () => {
  const { driver } = backend(() => reply('A partial answer', 'length'));
  await expect(driver.complete(request, AbortSignal.timeout(3000))).resolves.toEqual({ text: 'A partial answer', finishReason: 'length' });
});

it('allows an ordinary reply when tools are offered without a required choice', async () => {
  const { driver } = backend(() => reply('No call needed.'));
  await expect(driver.complete(request, AbortSignal.timeout(3000))).resolves.toEqual({ text: 'No call needed.' });
});

it.each([{}, { name: 'echo' }])('enforces tool choice through MCP without changing the prompt (%j)', async expectedFunctionCall => {
  const tools = [...request.tools, { ...echo, function: { ...echo.function, name: 'other' } }];
  const { driver } = backend(async prompt => {
    expect(prompt).toBe('Echo ping.');
    const menu = await mcp('tools/list', {});
    expect(menu.tools.map((tool: { name: string }) => tool.name)).toEqual(expectedFunctionCall.name ? ['echo'] : ['echo', 'other']);
    return reply('No call.');
  });
  await expect(driver.complete({ ...request, tools, expectedFunctionCall }, AbortSignal.timeout(3000))).rejects.toMatchObject({
    code: 'upstream', message: expect.stringContaining('did not satisfy tool choice')
  });
});

it('preflights invalid schemas without starting the OpenCode worker', async () => {
  const { driver, prompts } = backend(() => reply('Unreachable'));
  const tools = [{ ...echo, function: { ...echo.function, parameters: { type: 'invalid-type' } } }];
  await expect(driver.complete({ ...request, tools }, AbortSignal.timeout(3000))).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_tool_schema' } });
  expect(prompts).toHaveLength(0);
  await expect(readFile(join(directory, 'launches'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects a completed reply containing a native tool part with a replay barrier', async () => {
  const { driver } = backend(() => Response.json({ info: { finish: 'stop' }, parts: [{ type: 'tool' }, { type: 'text', text: 'Unreachable' }] }));
  await expect(driver.complete(request, AbortSignal.timeout(3000))).rejects.toMatchObject({ code: 'upstream', replay: 'unsafe' });
});

it('falls back to OpenCode for automatic tool requests when the native route is out of quota', async () => {
  const { driver, prompts } = backend(async () => reply((await callEcho()).content[0].text));
  const native = { id: 'kilo', supportsFunctionTools: true, available: async () => true,
    complete: vi.fn(async () => { throw new SourceError('quota', 'Synthetic quota', 60); }) };
  const pool = new Sources([driver, native], { registry: () => bundledRegistry, random: () => 0.99 });
  try {
    const fallback = await pool.complete({ ...request, model: 'grunt' }, AbortSignal.timeout(3000));
    expect(native.complete).toHaveBeenCalledOnce();
    expect(prompts).toHaveLength(1);
    expect(answeredBy.get(fallback)).toBe('opencode');
    expect(fallback.calls?.[0].function).toEqual({ name: 'echo', arguments: '{"value":"ping"}' });
  } finally { await pool.close(); }
});

const forbiddenResponses = [
  { label: 'plain policy', contentType: 'text/plain', body: 'prompt_policy_refused', backupCalls: 0 },
  { label: 'JSON prompt policy', contentType: 'application/json', body: '{"error":{"code":"prompt_policy_refused"}}', backupCalls: 0 },
  { label: 'JSON content policy', contentType: 'application/json', body: '{"error":{"code":"content_policy"}}', backupCalls: 0 },
  { label: 'access denial', contentType: 'application/json', body: '{"error":{"code":"access_denied"}}', backupCalls: 1 },
];

it.each(forbiddenResponses.flatMap(scenario => ['worker', 'relay'].map(path => ({ ...scenario, path }))))
  ('routes a $label response from the OpenCode $path', async ({ contentType, body, backupCalls, path }) => {
    const relayed = vi.fn();
    const provider = path === 'relay' ? createServer((incoming, outgoing) => {
      incoming.resume();
      outgoing.writeHead(403, { 'Content-Type': contentType }).end(body);
    }) : undefined;
    if (provider) {
      await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
      vi.stubEnv('OPENCODE_CONFIG_CONTENT', JSON.stringify({ provider: { opencode: { options: {
        baseURL: `http://127.0.0.1:${(provider.address() as { port: number }).port}`
      } } } }));
    }
    const { driver, prompts } = backend(async (prompt, model) => {
      if (!provider) return new Response(body, { status: 403, headers: { 'Content-Type': contentType } });
      const { baseURL } = (await workerConfig()).provider.opencode.options;
      const upstream = await fetch(`${baseURL}/chat/completions`, { method: 'POST', body: JSON.stringify({ model, prompt }) });
      relayed(upstream.status, upstream.headers.get('Content-Type'), await upstream.text());
      // The worker only reports the transport status, so the relay has to classify the body.
      return Response.json({ info: { error: { data: { statusCode: upstream.status } } } });
    });
    const other = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'backup reply' })) };
    const pool = new Sources([driver, other]);
    try {
      const result = pool.complete({ ...request, model: 'grunt', tools: [] }, AbortSignal.timeout(3000));
      if (backupCalls) await expect(result).resolves.toMatchObject({ text: 'backup reply' });
      else await expect(result).rejects.toMatchObject({ code: 'refused', replay: 'unsafe' });
      expect(other.complete).toHaveBeenCalledTimes(backupCalls);
      expect(prompts.map(p => p.text)).toEqual(['Echo ping.']);
      if (provider) expect(relayed).toHaveBeenCalledExactlyOnceWith(403, contentType, body);
    } finally {
      await pool.close();
      if (provider) {
        provider.closeAllConnections();
        await new Promise<void>(resolve => provider.close(() => resolve()));
      }
    }
  });
