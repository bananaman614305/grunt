import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { bundledRegistry } from '../registry.js';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { freeAccountApi, setupFreeAccountApi } from './free-account-api.js';
import { Sources } from './source.js';
import { defaultProviderOrigin, writeVaultEntry } from './vault.js';

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aArsAAAAASUVORK5CYII=' } };
const tools = [{ type: 'function', function: { name: 'record_color', parameters: { type: 'object' } } }];
const first = { role: 'user', content: [{ type: 'text', text: 'Record the color in this image' }, image] };
const upstreamCall = { id: 'call_upstream', type: 'function', function: { name: 'record_color', arguments: '{"color":"white"}' } };
const google = { thought_signature: 'dGVzdC1zaWduYXR1cmU=' };

it.each([
  { id: 'gemini', model: 'gemini-3.5-flash-lite', path: '/v1beta/openai/chat/completions' },
  { id: 'groq', model: 'qwen/qwen3.8-27b', path: '/openai/v1/chat/completions' }
] as const)('requires a verified free key and routes image and function history to $id', async ({ id, model, path }) => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-free-account-'));
  const origin = defaultProviderOrigin(id);
  const grant = { base_url: origin, token: 'synthetic-free-key' };
  const replies = [
    { content: 'ready' },
    { tool_calls: [{ ...upstreamCall, ...(id === 'gemini' ? { extra_content: { google } } : {}) }] },
    { content: 'recorded' }
  ];
  const fetcher = vi.fn<typeof fetch>(async () => {
    const message = replies.shift()!;
    return Response.json({ model, choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] });
  });
  const sources = new Sources([freeAccountApi(id, directory, { fetcher })], { registry: () => bundledRegistry });
  try {
    await recordDataSharingConsent(directory, [id]);
    await writeVaultEntry(id, { api_key: grant.token, origin, source: 'local' }, directory);
    expect(await sources.sources[0]!.available()).toBe(false);
    const signup = vi.fn(async (_goal: string) => grant);
    const signupUrl = bundledRegistry.adapters.find(adapter => adapter.id === id)!.signup!;
    await setupFreeAccountApi(id, signupUrl, { directory, notify() {}, signup, fetcher });
    expect(signup.mock.calls[0]![0]).toContain('has no active billing or payment method');
    expect(await readFile(join(directory, `${id}-free.json`), 'utf8')).not.toContain(grant.token);
    expect(await sources.sources[0]!.available()).toBe(true);

    const app = createLocalApp(sources);
    const request = (messages: unknown[]) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: id, messages, tools, max_tokens: 1000 })
    });
    const initial = await request([first]);
    expect(initial.status).toBe(200);
    expect(initial.headers.get('x-grunt-source')).toBe(id);
    const { choices: [{ message: assistant }] } = await initial.json() as { choices: [{ message: { tool_calls: [typeof upstreamCall] } }] };
    const [visibleCall] = assistant.tool_calls;
    expect(visibleCall.function).toEqual(upstreamCall.function);
    expect(visibleCall).not.toHaveProperty('extra_content');
    const continuation = await request([first, assistant, { role: 'tool', tool_call_id: visibleCall.id, content: 'OK' }]);
    expect(continuation.status).toBe(200);
    const requests = fetcher.mock.calls.map(([url, options]) => {
      expect(url).toBe(origin + path);
      return JSON.parse(String(options?.body));
    });
    expect(requests[1]).toMatchObject({ model, messages: [first], tools });
    expect(requests[2].messages).toMatchObject([first, {
      role: 'assistant',
      tool_calls: [{ ...upstreamCall, ...(id === 'gemini' ? { extra_content: { google } } : {}) }]
    }, { role: 'tool', tool_call_id: upstreamCall.id, content: 'OK' }]);

    await writeVaultEntry(id, { api_key: 'other-key', origin, source: 'squire' }, directory);
    expect(await sources.sources[0]!.available()).toBe(false);
  } finally {
    await sources.close();
    await rm(directory, { recursive: true, force: true });
  }
});
