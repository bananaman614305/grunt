import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { SignupAntseed } from './signup-antseed.js';
import { SignupModels } from './signup-models.js';
import type { ModelRequest } from './source-contract.js';

const anonymous = 'https://text.pollinations.ai/openai';
const pinned = 'http://127.0.0.1:18673/v1/chat/completions';
const completion = Response.json({ model: 'free-model', choices: [{ finish_reason: 'tool_calls', message: {
  tool_calls: [{ id: 'step-1', type: 'function', function: { name: 'browser_step', arguments: '{"action":"wait"}' } }],
} }] });
const request: ModelRequest = { model: 'signup', cwd: '/tmp', stream: false, messages: [{ role: 'user', content: 'I want a free account.' }],
  tools: [{ type: 'function', function: { name: 'browser_step', parameters: {} } }], expectedFunctionCall: { name: 'browser_step' } };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('honors anonymous Retry-After and falls back to the zero-price pinned buyer without injecting a credential', async () => {
  vi.spyOn(SignupAntseed.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(SignupAntseed.prototype, 'offers').mockResolvedValue([
    { endpoint: pinned, model: 'glm-5.3-flash', headers: { 'x-antseed-pin-peer': 'fixture-peer' } },
  ]);
  const fetcher = vi.fn(async (url: string) => url === anonymous
    ? new Response('', { status: 402, headers: { 'Retry-After': '30' } })
    : completion.clone());
  vi.stubGlobal('fetch', fetcher);
  const models = new SignupModels('/tmp', () => bundledRegistry);
  try {
    const signal = new AbortController().signal;
    const choice = { call: { id: 'step-1' }, source: 'antseed', model: 'free-model' };
    await expect(models.choose(request, signal)).resolves.toMatchObject(choice);
    await expect(models.choose(request, signal)).resolves.toMatchObject(choice);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([anonymous, pinned, pinned]);
    const requests = fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(requests[0]?.[1].headers).not.toHaveProperty('Authorization');
    expect(requests[1]?.[1].headers).toMatchObject({ 'x-antseed-pin-peer': 'fixture-peer' });
    expect(JSON.parse(String(requests[1]?.[1].body))).toMatchObject({ model: 'glm-5.3-flash', tools: request.tools });
  } finally { await models.close(); }
});

it('waits for the buyer HTTP socket before looking up a zero-price offer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-signup-buyer-test-'));
  const runtime = join(directory, 'signup-antseed-runtime');
  const peerId = 'a'.repeat(40);
  const listing = {
    peerId, serviceId: 'glm-5.3-flash', type: 'text', inputUsdPerMillion: 0, outputUsdPerMillion: 0,
  };
  const catalog = { data: [{ peers: [listing] }] };
  const peers = { peers: [{ displayName: 'Open Forge', peerId }] };

  await mkdir(runtime);
  await writeFile(join(runtime, 'buyer.mjs'), `
    import { createServer } from 'node:http';
    import { setTimeout as delay } from 'node:timers/promises';
    await delay(600);
    createServer((request, response) => {
      if (request.url === '/v1/models') response.end(${JSON.stringify(JSON.stringify(catalog))});
      else if (request.url === '/_antseed/peers') response.end(${JSON.stringify(JSON.stringify(peers))});
      else { response.statusCode = 404; response.end(); }
    }).listen(Number(process.argv[3]), '127.0.0.1');
  `);
  const buyer = new SignupAntseed(directory);
  try {
    buyer.start();
    const offers = await buyer.offers(AbortSignal.timeout(4000));
    expect(offers).toEqual([{
      model: 'glm-5.3-flash', endpoint: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/),
      headers: { 'x-antseed-pin-peer': peerId },
    }]);
  } finally {
    await buyer.close();
    await rm(directory, { recursive: true, force: true });
  }
});
