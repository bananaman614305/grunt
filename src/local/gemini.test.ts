import { activeProviderCredential } from './provider-grant.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { historicalRegistry } from './fixtures/declarative-transport.js';
import { createLocalApp } from './api.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { GEMINI_SKIP_THOUGHT_SIGNATURE, GeminiApi, setupGemini } from './gemini.js';
import { Sources } from './source.js';
import { defaultProviderOrigin, writeVaultEntry } from './vault.js';

const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aArsAAAAASUVORK5CYII=' } };
const tools = [{ type: 'function', function: { name: 'record_color', parameters: { type: 'object' } } }];
const first = { role: 'user', content: [{ type: 'text', text: 'Record the color in this image' }, image] };
const upstreamCall = { id: 'call_upstream', type: 'function', function: { name: 'record_color', arguments: '{"color":"white"}' } };
const google = { thought_signature: 'dGVzdC1zaWduYXR1cmU=' };

it('requires a verified free key and routes Gemini image input and function history', async () => {
  const id = 'gemini', model = 'gemini-3.5-flash-lite';
  const directory = await mkdtemp(join(tmpdir(), 'grunt-free-account-'));
  const origin = defaultProviderOrigin(id);
  const grant = { base_url: origin, token: 'synthetic-free-key' };
  const replies = [
    { content: 'ready' },
    { tool_calls: [{ ...upstreamCall, extra_content: { google } }] },
    { content: 'recorded' }
  ];
  const fetcher = vi.fn<typeof fetch>(async () => {
    const message = replies.shift()!;
    return Response.json({ model, choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] });
  });
  const sources = new Sources([new GeminiApi(directory, { fetcher })], { registry: historicalRegistry });
  try {
    await recordDataSharingConsent(directory, [id]);
    await writeVaultEntry(id, { api_key: grant.token, origin, source: 'local' }, directory);
    expect(await sources.sources[0]!.available()).toBe(false);
    expect(await activeProviderCredential(id, directory)).toBeUndefined();
    const signup = vi.fn(async (_goal: string) => grant);
    const signupUrl = historicalRegistry().adapters.find(adapter => adapter.id === id)!.signup!;
    await setupGemini(signupUrl, { directory, notify() {}, signup, fetcher });
    expect(signup.mock.calls[0]![0]).toContain('has no active billing or payment method');
    expect(await readFile(join(directory, `${id}-free.json`), 'utf8')).not.toContain(grant.token);
    expect(await sources.sources[0]!.available()).toBe(true);
    expect(await activeProviderCredential(id, directory)).toMatchObject({ grant, source: 'vault' });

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
      expect(url).toBe(origin + '/v1beta/openai/chat/completions');
      return JSON.parse(String(options?.body));
    });
    expect(requests[1]).toMatchObject({ model, messages: [first], tools });
    expect(requests[2].messages).toMatchObject([first, {
      role: 'assistant',
      tool_calls: [{ ...upstreamCall, extra_content: { google } }]
    }, { role: 'tool', tool_call_id: upstreamCall.id, content: 'OK' }]);

    await writeVaultEntry(id, { api_key: 'other-key', origin, source: 'squire' }, directory);
    expect(await sources.sources[0]!.available()).toBe(false);
    expect(await activeProviderCredential(id, directory)).toBeUndefined();
  } finally {
    await sources.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('attaches the Gemini bypass thought signature to unsigned tool calls from prior providers while keeping cached Gemini signatures', async () => {
  const id = 'gemini', model = 'gemini-3.5-flash-lite';
  const directory = await mkdtemp(join(tmpdir(), 'grunt-gemini-failover-'));
  const origin = defaultProviderOrigin(id);
  const grant = { base_url: origin, token: 'synthetic-free-key' };
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { tool_calls: [{ ...upstreamCall, extra_content: { google } }] }, finish_reason: 'tool_calls' }] }))
    .mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: 'continued' }, finish_reason: 'stop' }] }));
  const source = new GeminiApi(directory, { fetcher, loadGrant: async () => grant });
  const priorCall1 = { id: 'call_other_1', type: 'function' as const, function: { name: 'record_color', arguments: '{"color":"blue"}' } };
  const priorCall2 = { id: 'call_other_2', type: 'function' as const, function: { name: 'record_color', arguments: '{"color":"green"}' } };
  try {
    const firstTurn = await source.complete({
      model: id, cwd: directory, tools, stream: false, maxTokens: 256,
      messages: [
        { role: 'user', content: 'Inspect and record colors' },
        { role: 'assistant', content: '', tool_calls: [priorCall1, priorCall2] },
        { role: 'tool', tool_call_id: priorCall1.id, content: 'ok' },
        { role: 'tool', tool_call_id: priorCall2.id, content: 'ok' }
      ]
    }, AbortSignal.timeout(1000));
    expect(firstTurn.calls).toHaveLength(1);
    const geminiCall = firstTurn.calls![0]!;

    const secondTurn = await source.complete({
      model: id, cwd: directory, tools, stream: false, maxTokens: 256,
      messages: [
        { role: 'user', content: 'Inspect and record colors' },
        { role: 'assistant', content: '', tool_calls: [priorCall1, priorCall2] },
        { role: 'tool', tool_call_id: priorCall1.id, content: 'ok' },
        { role: 'tool', tool_call_id: priorCall2.id, content: 'ok' },
        { role: 'assistant', content: '', tool_calls: [geminiCall] },
        { role: 'tool', tool_call_id: geminiCall.id, content: 'ok' }
      ]
    }, AbortSignal.timeout(1000));
    expect(secondTurn.text).toBe('continued');

    const sentFirst = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    expect(sentFirst.messages[1].tool_calls).toEqual([
      { ...priorCall1, extra_content: { google: { thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE } } },
      priorCall2
    ]);

    const sentSecond = JSON.parse(String(fetcher.mock.calls[1]![1]?.body));
    // Prior non-Gemini turn gets the official bypass sentinel; Gemini's own turn keeps its real cached signature.
    expect(sentSecond.messages[1].tool_calls).toEqual([
      { ...priorCall1, extra_content: { google: { thought_signature: GEMINI_SKIP_THOUGHT_SIGNATURE } } },
      priorCall2
    ]);
    expect(sentSecond.messages[4].tool_calls).toEqual([
      { ...upstreamCall, extra_content: { google } }
    ]);
    expect(sentSecond.messages[5]).toMatchObject({ role: 'tool', tool_call_id: upstreamCall.id });
  } finally {
    await source.close();
    await rm(directory, { recursive: true, force: true });
  }
});
