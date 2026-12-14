import { historicalRegistry } from './fixtures/declarative-transport.js';
import { DeclarativeApi } from './declarative-api.js';
import { CLOUDFLARE_GEMMA, readCloudflareGrant, writeCloudflareGrant, setupCloudflare } from './fixtures/compatible-api.js';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { configure } from './source-factory.js';
import { Sources } from './source.js';
import { writeVaultEntry } from './vault.js';

const paths: string[] = [];
afterEach(async () => { vi.useRealTimers(); await Promise.all(paths.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const account = '6e97e79c389234e4c8aa7837ee3e2a94';
const grant = { base_url: 'https://grant.test/egress', token: 'synthetic-grant', account_id: account };
const chat = `${grant.base_url}/client/v4/accounts/${account}/ai/v1/chat/completions`;
async function directory(approved = true) {
  const path = await mkdtemp(join(tmpdir(), 'grunt-cloudflare-')); paths.push(path);
  if (approved) await recordDataSharingConsent(path, ['cloudflare']);
  return path;
}
const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };
const tool = { type: 'function', function: { name: 'record_code', parameters: { type: 'object', properties: { code: { type: 'string' } } } } };
const imageBody = { model: 'grunt', max_tokens: 512, messages: [{ role: 'user', content: [{ type: 'text', text: 'Read the code.' }, image] }] };
// Workers AI streams null for unchanged fields.
const frame = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ model: CLOUDFLARE_GEMMA, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null, ...extra }] })}\n\n`;
const textStream = (model = CLOUDFLARE_GEMMA) => new Response([
  frame({ role: 'assistant', content: '', reasoning_content: null }).replace(CLOUDFLARE_GEMMA, model),
  frame({ reasoning_content: 'The image shows K7Q4.' }),
  frame({ role: null, content: 'K7Q4' }),
  frame({}, { finish_reason: 'stop' }),
  `data: ${JSON.stringify({ model: CLOUDFLARE_GEMMA, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 390, completion_tokens: 118, neurons: 6.76 } })}\n\n`,
  'data: [DONE]\n\n'
].join(''), { headers: { 'Content-Type': 'text/event-stream' } });

it('includes Cloudflare from the configured pool', () => {
  expect(configure({}).sources.some(source => source.id === 'cloudflare')).toBe(true);
});

it('sends only the named function in required mode and preserves Workers AI image input', async () => {
  const path = await directory(); await writeCloudflareGrant(grant, path);
  const call = { id: 'call_code', type: 'function', function: { name: 'record_code', arguments: '{"code":"K7Q4"}' } };
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    const sent = JSON.parse(String(init?.body));
    if (!sent.tools) return textStream();
    return new Response([
      frame({ role: 'assistant', tool_calls: [{ index: 0, ...call }] }),
      frame({}, { finish_reason: 'tool_calls' }),
      'data: [DONE]\n\n'
    ].join(''), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const cf = new DeclarativeApi('cloudflare', { registry: historicalRegistry, directory: path, fetcher });
  expect(cf.supportsFunctionTools).toBe(true);
  const sources = new Sources([cf], { registry: historicalRegistry });
  try {
    const app = createLocalApp(sources);
    const toolResponse = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        ...imageBody,
        model: 'cloudflare',
        tools: [{ ...tool, function: { ...tool.function, name: 'other' } }, tool],
        tool_choice: { type: 'function', function: { name: 'record_code' } }
      })
    });
    expect(toolResponse.status).toBe(200);
    await expect(toolResponse.json()).resolves.toMatchObject({
      choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [call] } }]
    });
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]?.body))).toMatchObject({ tools: [tool], tool_choice: 'required' });

    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...imageBody, model: 'cloudflare' })
    });
    expect(response.status).toBe(200); expect(response.headers.get('x-grunt-source')).toBe('cloudflare');
    const reply = await response.json() as { choices: { message: { content: string }; finish_reason: string }[] };
    expect(reply.choices[0]!.finish_reason).toBe('stop');
    expect(reply.choices[0]!.message.content).toBe('K7Q4');
    expect(fetcher.mock.calls[1]![0]).toBe(chat);
    const init = fetcher.mock.calls[1]![1]!;
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer synthetic-grant');
    const sent = JSON.parse(String(init.body));
    expect(sent).toMatchObject({ model: CLOUDFLARE_GEMMA, max_tokens: 512 });
    expect(sent.messages.at(-1).content).toContainEqual(image);
  } finally { await sources.close(); }
});

it('does not credit a different model to the pinned Gemma route', async () => {
  const path = await directory(); await writeCloudflareGrant(grant, path);
  const source = new DeclarativeApi('cloudflare', { registry: historicalRegistry, directory: path, fetcher: async () => textStream('@cf/qwen/qwen3-30b-a3b-fp8') });
  await expect(source.complete({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: path, stream: false }, AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'upstream' });
});

it('stays unavailable without an account receipt', async () => {
  expect(await new DeclarativeApi('cloudflare', { registry: historicalRegistry, directory: await directory() }).available()).toBe(false);
});

it('keeps a private receipt and rejects an account ID that is not a valid cloudflare account ID', async () => {
  const path = await directory();
  await writeCloudflareGrant(grant, path);
  expect(await readCloudflareGrant(path)).toEqual(grant);
  expect((await stat(join(path, 'cloudflare.json'))).mode & 0o777).toBe(0o600);
  await expect(writeCloudflareGrant({ ...grant, account_id: '../other' }, path)).rejects.toThrow('account');
  expect(JSON.parse(await readFile(join(path, 'cloudflare.json'), 'utf8')).account_id).toBe(account);
});

it('reports daily allocation and capacity errors without inventing a reset', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-11-29T22:00:00Z'), toFake: ['Date'] });
  const path = await directory(); await writeCloudflareGrant(grant, path);
  const limited = (code: number) => async () => Response.json({ success: false, errors: [{ code, message: 'limited' }] }, { status: 429 });
  const request = { model: 'grunt', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], cwd: path, stream: false };
  await expect(new DeclarativeApi('cloudflare', { registry: historicalRegistry, directory: path, fetcher: limited(3036) }).complete(request, AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'quota', retryAfter: undefined });
  const busy = await new DeclarativeApi('cloudflare', { registry: historicalRegistry, directory: path, fetcher: limited(3040) }).complete(request, AbortSignal.timeout(1000)).catch(error => error);
  expect(busy).toMatchObject({ code: 'quota' });
  expect(busy.retryAfter).not.toBe(2 * 3600);
});

const key = 'synthetic-cloudflare-token';
const gemma = { success: true, result: [{ name: CLOUDFLARE_GEMMA }] };
const search = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/models/search?search=gemma-4-26b-a4b-it`;
function cloudflareApi(responses: Record<string, unknown>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${key}`);
    return String(input) in responses ? Response.json(responses[String(input)]) : Response.json({ success: false }, { status: 403 });
  });
}

it('connects the local Grunt vault Cloudflare token that serves Gemma on a listed account, without inference', async () => {
  const path = await directory(); await writeVaultEntry('cloudflare', { api_key: key }, path);
  const fetcher = cloudflareApi({ 'https://api.cloudflare.com/client/v4/accounts': { success: true, result: [{ id: account }] }, [search]: gemma });
  const notify = vi.fn();
  await setupCloudflare({ directory: path, env: {}, fetcher, notify });
  expect(await readCloudflareGrant(path, {})).toEqual({ base_url: 'https://api.cloudflare.com', token: key, account_id: account });
  // The receipt names the account only; the token stays in the vault.
  expect(JSON.parse(await readFile(join(path, 'cloudflare.json'), 'utf8'))).toEqual({ account_id: account });
  expect(fetcher.mock.calls.some(([url]) => String(url).includes('chat/completions'))).toBe(false);
  expect(notify).toHaveBeenCalledWith('Cloudflare Workers AI Gemma 4: connected through the local Grunt vault');
});

it('uses GRUNT_CLOUDFLARE_ACCOUNT_ID for a Workers AI token that lists no accounts', async () => {
  const path = await directory();
  const fetcher = cloudflareApi({ 'https://api.cloudflare.com/client/v4/accounts': { success: true, result: [] }, [search]: gemma });
  await setupCloudflare({ directory: path, env: { GRUNT_VAULT_CLOUDFLARE_KEY: key, GRUNT_CLOUDFLARE_ACCOUNT_ID: account.toUpperCase() }, fetcher, notify: () => {} });
  expect(JSON.parse(await readFile(join(path, 'cloudflare.json'), 'utf8'))).toEqual({ account_id: account });
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([search]);
  await expect(setupCloudflare({ directory: await directory(), env: { GRUNT_VAULT_CLOUDFLARE_KEY: key, GRUNT_CLOUDFLARE_ACCOUNT_ID: '../other' }, fetcher, notify: () => {} }))
    .rejects.toThrow('not a valid cloudflare account ID');
});

it('fails setup without a local vault token or a token that reaches Gemma', async () => {
  const none = cloudflareApi({ 'https://api.cloudflare.com/client/v4/accounts': { success: true, result: [{ id: account }] } });
  const env = { GRUNT_VAULT_CLOUDFLARE_KEY: key };
  await expect(setupCloudflare({ directory: await directory(), env, fetcher: none, notify: () => {} })).rejects.toThrow('cannot reach Cloudflare Workers AI Gemma 4');
  await expect(setupCloudflare({ directory: await directory(), env: {}, fetcher: none, notify: () => {} })).rejects.toThrow('usegrunt vault set cloudflare');
});

it('preserves HTTP 503 status and retry info during discovery while skipping inaccessible accounts', async () => {
  const unavailable = await setupCloudflare({
    directory: await directory(),
    env: { GRUNT_VAULT_CLOUDFLARE_KEY: key },
    fetcher: async () => new Response('busy', { status: 503, headers: { 'Retry-After': '19' } }),
    notify: () => {}
  }).catch(error => error);
  expect(unavailable).toMatchObject({ retryAfter: 19, diagnostics: { httpStatus: 503 } });

  const deniedAccount = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const path = await directory();
  const fetcher = vi.fn<typeof fetch>(async input => {
    const url = String(input);
    if (url.endsWith('/accounts')) return Response.json({ success: true, result: [{ id: deniedAccount }, { id: account }] });
    if (url.includes(deniedAccount)) return Response.json({ success: false }, { status: 403 });
    return Response.json(gemma);
  });
  await setupCloudflare({ directory: path, env: { GRUNT_VAULT_CLOUDFLARE_KEY: key }, fetcher, notify: () => {} });
  expect(JSON.parse(await readFile(join(path, 'cloudflare.json'), 'utf8'))).toEqual({ account_id: account });

  const acceptedPath = await directory();
  const accepted = await setupCloudflare({
    directory: acceptedPath,
    env: { GRUNT_VAULT_CLOUDFLARE_KEY: key },
    fetcher: async () => Response.json({ success: true, result: [{ id: account }] }, { status: 202 }),
    notify: () => {}
  }).catch(error => error);
  expect(accepted).toMatchObject({ code: 'upstream', diagnostics: { httpStatus: 202 } });
  await expect(readFile(join(acceptedPath, 'cloudflare.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reuses saved account access using injected env and fetcher without hitting process.env or global fetch (setup-account-path-env-1)', async () => {
  const path = await directory();
  await writeVaultEntry('cloudflare', { api_key: key }, path);
  const discover = cloudflareApi({ 'https://api.cloudflare.com/client/v4/accounts': { success: true, result: [{ id: account }] }, [search]: gemma });
  await setupCloudflare({ directory: path, env: {}, fetcher: discover, notify: () => {} });
  // Remove on-disk vault entry so reuse must resolve GRUNT_VAULT_CLOUDFLARE_KEY strictly from injected env.
  await rm(join(path, 'vault.json'), { force: true });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unexpected global fetch'); }));
  const reuseFetcher = vi.fn<typeof fetch>(async () => { throw new Error('unexpected account discovery during reuse'); });
  const notify = vi.fn();
  try {
    await expect(setupCloudflare({
      directory: path,
      env: { GRUNT_VAULT_CLOUDFLARE_KEY: key },
      fetcher: reuseFetcher,
      notify
    })).resolves.toBe('reused');
    expect(notify).toHaveBeenCalledWith('Cloudflare Workers AI Gemma 4: saved access reused');
    expect(reuseFetcher).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
