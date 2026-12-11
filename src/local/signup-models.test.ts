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
    await expect(models.choose(request, signal)).resolves.toMatchObject({ id: 'step-1' });
    await expect(models.choose(request, signal)).resolves.toMatchObject({ id: 'step-1' });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([anonymous, pinned, pinned]);
    const requests = fetcher.mock.calls as unknown as [string, RequestInit][];
    expect(requests[0]?.[1].headers).not.toHaveProperty('Authorization');
    expect(requests[1]?.[1].headers).toMatchObject({ 'x-antseed-pin-peer': 'fixture-peer' });
    expect(JSON.parse(String(requests[1]?.[1].body))).toMatchObject({ model: 'glm-5.3-flash', tools: request.tools });
  } finally { await models.close(); }
});
