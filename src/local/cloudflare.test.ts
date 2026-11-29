import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { createLocalApp } from './api.js';
import { Cloudflare, CLOUDFLARE_GEMMA, readCloudflareGrant, writeCloudflareGrant } from './cloudflare.js';
import { setupCloudflare } from './cloudflare-setup.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { configure } from './main.js';
import { Sources } from './source.js';
import type { SetupSquire } from './setup.js';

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
const body = { model: 'grunt', max_tokens: 512, tools: [tool], messages: [{ role: 'user', content: [{ type: 'text', text: 'Record the code.' }, image] }] };
// Workers AI streams null for unchanged fields, including tool-call id and name.
const frame = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  `data: ${JSON.stringify({ model: CLOUDFLARE_GEMMA, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null, ...extra }] })}\n\n`;
const toolStream = (model = CLOUDFLARE_GEMMA) => new Response([
  frame({ role: 'assistant', content: '', reasoning_content: null }).replace(CLOUDFLARE_GEMMA, model),
  frame({ reasoning_content: 'The image shows K7Q4.' }),
  frame({ role: null, content: null, tool_calls: [{ id: 'call_1', index: 0, type: 'function', function: { name: 'record_code', arguments: '' } }] }),
  frame({ role: null, content: null, tool_calls: [{ id: null, index: 0, type: 'function', function: { name: null, arguments: '{"code": "K7Q4"}' } }] }),
  frame({}, { finish_reason: 'tool_calls' }),
  `data: ${JSON.stringify({ model: CLOUDFLARE_GEMMA, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 390, completion_tokens: 118, neurons: 6.76 } })}\n\n`,
  'data: [DONE]\n\n'
].join(''), { headers: { 'Content-Type': 'text/event-stream' } });

it('ships Cloudflare Workers AI Gemma 4 as an image and function-tool route', () => {
  const adapter = bundledRegistry.adapters.find(entry => entry.id === 'cloudflare')!;
  expect(adapter).toMatchObject({ kind: 'model', install: 'builtin:cloudflare', model: CLOUDFLARE_GEMMA, modalities: ['text', 'image'] });
  expect(configure({}).sources.some(source => source.id === 'cloudflare')).toBe(true);
});

it('routes an image with a client function tool to the account Workers AI endpoint and returns the tool call', async () => {
  const path = await directory(); await writeCloudflareGrant(grant, path);
  const fetcher = vi.fn<typeof fetch>(async () => toolStream());
  const sources = new Sources([new Cloudflare({ directory: path, fetcher })], { registry: () => bundledRegistry });
  try {
    const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    expect(response.status).toBe(200); expect(response.headers.get('x-grunt-source')).toBe('cloudflare');
    const reply = await response.json() as { choices: { message: { tool_calls: { id: string; function: unknown }[] }; finish_reason: string }[] };
    expect(reply.choices[0]!.finish_reason).toBe('tool_calls');
    expect(reply.choices[0]!.message.tool_calls).toEqual([expect.objectContaining({ function: { name: 'record_code', arguments: '{"code": "K7Q4"}' } })]);
    expect(fetcher.mock.calls[0]![0]).toBe(chat);
    const init = fetcher.mock.calls[0]![1]!;
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer synthetic-grant');
    const sent = JSON.parse(String(init.body));
    expect(sent).toMatchObject({ model: CLOUDFLARE_GEMMA, tools: [tool], max_tokens: 512 });
    expect(sent.messages.at(-1).content).toContainEqual(image);
  } finally { await sources.close(); }
});

it('does not credit a different model to the pinned Gemma route', async () => {
  const path = await directory(); await writeCloudflareGrant(grant, path);
  const source = new Cloudflare({ directory: path, fetcher: async () => toolStream('@cf/qwen/qwen3-30b-a3b-fp8') });
  await expect(source.complete({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: path, stream: false }, AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'upstream' });
});

it('refuses without data-sharing approval and stays unavailable without an account receipt', async () => {
  const unapproved = await directory(false); await writeCloudflareGrant(grant, unapproved);
  const fetcher = vi.fn<typeof fetch>();
  const source = new Cloudflare({ directory: unapproved, fetcher });
  expect(await source.available()).toBe(false);
  await expect(source.complete({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: unapproved, stream: false }, AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'refused' });
  expect(fetcher).not.toHaveBeenCalled();
  expect(await new Cloudflare({ directory: await directory() }).available()).toBe(false);
});

it('keeps a private receipt and rejects an account ID that is not a Cloudflare account ID', async () => {
  const path = await directory();
  await writeCloudflareGrant(grant, path);
  expect(await readCloudflareGrant(path)).toEqual(grant);
  expect((await stat(join(path, 'cloudflare.json'))).mode & 0o777).toBe(0o600);
  await expect(writeCloudflareGrant({ ...grant, account_id: '../other' }, path)).rejects.toThrow('account');
  expect(JSON.parse(await readFile(join(path, 'cloudflare.json'), 'utf8')).account_id).toBe(account);
});

it('rests until 00:00 UTC after the daily free Neuron allocation is used, but not on busy capacity', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-11-29T22:00:00Z'), toFake: ['Date'] });
  const path = await directory(); await writeCloudflareGrant(grant, path);
  const limited = (code: number) => async () => Response.json({ success: false, errors: [{ code, message: 'limited' }] }, { status: 429 });
  const request = { model: 'grunt', messages: [{ role: 'user' as const, content: 'hi' }], tools: [], cwd: path, stream: false };
  await expect(new Cloudflare({ directory: path, fetcher: limited(3036) }).complete(request, AbortSignal.timeout(1000)))
    .rejects.toMatchObject({ code: 'quota', retryAfter: 2 * 3600 });
  const busy = await new Cloudflare({ directory: path, fetcher: limited(3040) }).complete(request, AbortSignal.timeout(1000)).catch(error => error);
  expect(busy).toMatchObject({ code: 'quota' });
  expect(busy.retryAfter).not.toBe(2 * 3600);
});

function squire(responses: Record<string, unknown>, credentials: unknown[]) {
  const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'list_credentials') return { credentials };
    const http = args.http as { url: string };
    const key = `${args.reference as string} ${http.url}`;
    return key in responses ? { response: { status: 200, body: JSON.stringify(responses[key]) } } : { response: { status: 403, body: '{}' } };
  });
  const grantFor = vi.fn(async () => ({ base_url: 'https://grant.test/egress', token: 'minted' }));
  return { call, grantFor, squire: { call, credentials: { list: vi.fn(), grant: grantFor }, runs: { start: vi.fn(), get: vi.fn() } } as unknown as SetupSquire & { call: typeof call } };
}
const credential = (reference: string, extra: Record<string, unknown> = {}) => ({ reference, service: 'Cloudflare', label: reference, field_names: ['value'], allowed_hosts: ['api.cloudflare.com'], ...extra });

it('connects the Squire token that serves Gemma on an account another token lists, without inference', async () => {
  const path = await directory();
  const accounts = { success: true, result: [{ id: account }] };
  const gemma = { success: true, result: [{ name: CLOUDFLARE_GEMMA }] };
  const { call, grantFor, squire: client } = squire({
    'vault://pages https://api.cloudflare.com/client/v4/accounts': accounts,
    [`vault://workers-ai https://api.cloudflare.com/client/v4/accounts/${account}/ai/models/search?search=gemma-4-26b-a4b-it`]: gemma
  }, [credential('vault://pages'), credential('vault://workers-ai'), credential('vault://multi', { field_names: ['a', 'b'] }), credential('vault://elsewhere', { allowed_hosts: ['example.com'] })]);
  const notify = vi.fn();
  await setupCloudflare({ directory: path, squire: client, notify });
  expect(grantFor).toHaveBeenCalledWith('vault://workers-ai');
  expect(await readCloudflareGrant(path)).toEqual({ base_url: 'https://grant.test/egress', token: 'minted', account_id: account });
  expect(call.mock.calls.some(([, args]) => String((args.http as { url?: string } | undefined)?.url).includes('chat/completions'))).toBe(false);
  expect(call.mock.calls.every(([name, args]) => name === 'list_credentials' || !['vault://multi', 'vault://elsewhere'].includes(args.reference as string))).toBe(true);
  expect(notify).toHaveBeenCalledWith('Cloudflare Workers AI: Gemma 4 connected through Trusty Squire');
});

it('fails setup without data-sharing approval or a Squire token that reaches Gemma', async () => {
  const { squire: none } = squire({}, [credential('vault://workers-ai')]);
  await expect(setupCloudflare({ directory: await directory(false), squire: none, notify: () => {} })).rejects.toThrow('data-sharing');
  await expect(setupCloudflare({ directory: await directory(), squire: none, notify: () => {} })).rejects.toThrow('can reach Workers AI Gemma 4');
  const { squire: empty } = squire({}, []);
  await expect(setupCloudflare({ directory: await directory(), squire: empty, notify: () => {} })).rejects.toThrow('needs a Cloudflare API token');
});
