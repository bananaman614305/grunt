import type { ModelRequest } from './source.js';
import { Sources, endingOf, guardToolCalls } from './source.js';
import { createLocalApp } from './api.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { recordDataSharingConsent } from './data-sharing.js';
import { claudeCodeRequest } from './fixtures/claude-code-tools.js';
import { DeclarativeApi, setupDeclarativeApi } from './declarative-api.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';

const millionseekAdapter = migratedAdapter('millionseek');
const MILLIONSEEK_MODEL = millionseekAdapter.model;

const now = Date.parse('2026-11-20T15:00:00Z'), reset = '2026-11-21T00:00:00.000Z';
const grant = { base_url: 'https://100milionseek.top', token: 'synthetic-key' };
let directory: string;
const headers = (remaining = 100000000) => ({ 'x-quota-limit': '100000000', 'x-quota-used': String(100000000 - remaining), 'x-quota-remaining': String(remaining), 'x-quota-reset': reset });
const status = () => ({ updated_at: new Date(now).toISOString(), base_daily_tokens: 100000000, model: { id: MILLIONSEEK_MODEL, context_length: 198000, max_output_tokens: 65536, tools: true }, allowance: { reset: '00:00 UTC', session_limit: 5, daily_tokens: 100000000 } });
const offer = () => ({ id: MILLIONSEEK_MODEL, owned_by: '100milionseek', context_length: 198000, max_output_tokens: 65536, quota_multiplier: 1 });
const answer = () => ({ model: MILLIONSEEK_MODEL, choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 2 } });
const req = () => ({ model: 'millionseek', messages: [{ role: 'user', content: 'Synthetic hello' }], tools: [], stream: false, cwd: directory, maxTokens: 128 });
function transport(options: { state?: unknown; model?: unknown; completion?: unknown; quota?: number; response?: () => Response } = {}) {
  return vi.fn<typeof fetch>(async input => String(input).endsWith('/api/status') ? Response.json(options.state ?? status())
    : String(input).endsWith('/v1/models') ? Response.json({ data: [options.model ?? offer()] }, { headers: headers(options.quota) })
      : options.response?.() ?? Response.json(options.completion ?? answer(), { headers: headers() }));
}
const source = (fetcher: typeof fetch, access = grant) => new DeclarativeApi('millionseek', { adapter: () => millionseekAdapter, directory, fetcher, now: () => now, loadGrant: async () => access });
beforeEach(async () => { vi.spyOn(Date, 'now').mockReturnValue(now); directory = await mkdtemp(join(tmpdir(), 'millionseek-')); });
afterEach(async () => { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });

it('replaces a rejected account key by email and completes chat with the installed replacement', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const upstream = transport();
  const fetcher: typeof fetch = (input, init) =>
    new Headers(init?.headers).get('authorization') === 'Bearer rejected'
      ? Promise.resolve(new Response('Invalid API key.', { status: 401 }))
      : upstream(input, init);
  let token = 'rejected';
  const squire = {
    call: async () => ({ credentials: [{ service: '100milionseek', reference: 'vault://test/account',
      allowed_hosts: ['100milionseek.top'], field_names: ['value'] }] }),
    credentials: { list: async () => [], grant: async () => ({ ...grant, token }) },
    signup: async (_service: string, url: string, goal: string) => {
      expect(url).toBe('https://100milionseek.top/recover');
      expect(goal).toContain('Make my new key');
      expect(goal).not.toContain('Use the account’s existing key');
      token = 'replacement';
    }
  };
  await setupDeclarativeApi(millionseekAdapter, { directory, squire, fetcher, now: () => now,
    background: false, notify: () => {} });
  const installed = new DeclarativeApi('millionseek', { directory, adapter: () => millionseekAdapter, fetcher, now: () => now });
  await expect(installed.complete(req(), AbortSignal.timeout(1000))).resolves.toMatchObject({ text: 'Hello' });
  expect(new Headers(upstream.mock.calls.at(-1)?.[1]?.headers).get('authorization')).toBe('Bearer replacement');
});

it('pins the exact free endpoint and base recurring allowance independently of bonuses', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); const fetcher = transport({ state: { ...status(), allowance: { ...status().allowance, daily_tokens: 400000000 } } });
  const s = source(fetcher); await expect(s.complete(req(), AbortSignal.timeout(1000))).resolves.toEqual({ text: 'Hello', inputTokens: 20, outputTokens: 2 });
  const [url, init] = fetcher.mock.calls.at(-1)!; expect(url).toBe('https://100milionseek.top/v1/chat/completions'); expect(init?.redirect).toBe('error');
  expect(JSON.parse(String(init?.body))).toEqual({ model: MILLIONSEEK_MODEL, messages: req().messages, stream: true, stream_options: { include_usage: true }, max_tokens: 128 });
  const withoutLimit: ModelRequest = req(); delete withoutLimit.maxTokens;
  await s.complete(withoutLimit, AbortSignal.timeout(1000));
  expect(JSON.parse(String(fetcher.mock.calls.at(-1)![1]?.body))).not.toHaveProperty('max_tokens');
  expect(s.quotaWindow()).toEqual({ startedAt: Date.parse('2026-11-20T00:00:00Z'), resetAt: Date.parse(reset) });
});
it.each([
  { ...status(), updated_at: '2026-11-19T15:00:00Z' }, { ...status(), base_daily_tokens: 0 },
  { ...status(), model: { ...status().model, tools: false } }, { ...status(), allowance: { ...status().allowance, reset: 'rolling' } },
])('rejects stale or changed permanent free entitlement before inference', async state => {
  await recordDataSharingConsent(directory, ['millionseek']); const fetcher = transport({ state });
  await expect(source(fetcher).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' }); expect(fetcher).toHaveBeenCalledTimes(1);
});
it.each([{ ...offer(), id: 'paid-model' }, { ...offer(), context_length: 32000 }, { ...offer(), quota_multiplier: 5 }])('rejects catalog route changes before inference', async model => {
  await recordDataSharingConsent(directory, ['millionseek']); const fetcher = transport({ model });
  await expect(source(fetcher).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' }); expect(fetcher).toHaveBeenCalledTimes(2);
});
it('does not send credentials to an injected endpoint', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); const fetcher = transport();
  await expect(source(fetcher, { ...grant, base_url: 'https://example.com' }).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' }); expect(fetcher).not.toHaveBeenCalled();
});
it('stops at the daily allowance without sending inference and reports midnight reset', async () => {
  await recordDataSharingConsent(directory, ['millionseek']); const fetcher = transport({ quota: 0 });
  await expect(source(fetcher).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'quota', retryAfter: 9 * 3600 }); expect(fetcher).toHaveBeenCalledTimes(2);
});
it.each([
  ['daily_quota_exceeded', '2'],
  ['daily_quota_exceeded', undefined],
  ['session_limit_reached', '2']
])('answers %s with Retry-After %s through the completion endpoint', async (code, hint) => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const fetcher = transport({ response: () => Response.json({ error: { code } }, { status: 429, ...(hint ? { headers: { 'Retry-After': hint } } : {}) }) });
  const sources = new Sources([source(fetcher)]);
  try {
    const response = await createLocalApp(sources).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'millionseek', messages: req().messages })
    });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(hint ?? String((Date.parse(reset) - now) / 1000));
    if (!hint) expect((await response.json()).error.message).toContain('earliest reset in 9h');
  } finally { await sources.close(); }
});
it.each([{ ...answer(), model: 'unverified' }, { ...answer(), usage: { prompt_tokens: 20, completion_tokens: 129 } }, { ...answer(), usage: { prompt_tokens: 20, completion_tokens: 2, cost: 1 } }])('rejects model, output-budget and charge attestation failures', async completion => {
  await recordDataSharingConsent(directory, ['millionseek']); await expect(source(transport({ completion })).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
});
it('translates native OpenCode reads and replays Claude Code results as OpenCode tool history', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const fetcher = transport({ completion: {
    ...answer(),
    choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{
      id: 'call-read', type: 'function',
      function: { name: 'read', arguments: '{"filePath":"/tmp/opencode/abc/src/count.ts","offset":2,"limit":3}' }
    }] } }]
  } });
  const s = source(fetcher);
  const request = claudeCodeRequest(0, 'millionseek');
  expect(s.supportsFunctionTools).toBe(true);
  const reply = await s.complete(request, AbortSignal.timeout(1000));
  expect(reply.calls).toEqual([{
    id: 'call-read', type: 'function',
    function: { name: 'Read', arguments: '{"file_path":"src/count.ts","offset":2,"limit":3}' }
  }]);
  const messages: ModelRequest['messages'] = [...request.messages,
    { role: 'assistant', content: '', reasoning_content: 'Read the indicated lines, then use the result.', tool_calls: reply.calls! },
    { role: 'tool', tool_call_id: 'call-read', content: '     2\treturn items.length + 1;' }
  ];
  await s.complete({ ...request, messages }, AbortSignal.timeout(1000));
  const body = JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body));
  expect(body.messages.slice(-2)).toEqual([
    { role: 'assistant', content: '', reasoning_content: 'Read the indicated lines, then use the result.', tool_calls: [{
      id: 'call-read', type: 'function', function: { name: 'read', arguments: '{"filePath":"src/count.ts","offset":2,"limit":3}' }
    }] },
    { role: 'tool', tool_call_id: 'call-read', content: '<path>src/count.ts</path>\n<type>file</type>\n<content>\n2: return items.length + 1;\n</content>' }
  ]);
  await s.close();
});

it('advertises the translated MillionSeek route for coding and preserves plain chat', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const fetcher = transport();
  const sources = new Sources([source(fetcher)]);
  const app = createLocalApp(sources);
  try {
    const reply = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'millionseek', messages: req().messages })
    });
    expect(reply.status).toBe(200);
    await expect(reply.json()).resolves.toMatchObject({ choices: [{ message: { content: 'Hello' } }] });
    const read = { type: 'function', function: { name: 'read', parameters: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path']
    } } };
    const snapshot = { ...read, function: { ...read.function, name: 'read_snapshot' } };
    const fallback = await app.request('http://localhost:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'millionseek', messages: req().messages, tools: [read, snapshot],
        tool_choice: { type: 'function', function: { name: 'read' } } })
    });
    expect(fallback.status).toBe(200);
    await expect(fallback.json()).resolves.toMatchObject({
      choices: [{ message: { content: 'Hello' }, finish_reason: 'stop' }]
    });
    expect(JSON.parse(String(fetcher.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ tools: [read], tool_choice: 'required' });
    const status = await app.request('http://localhost:8788/v1/status');
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({ sources: [expect.objectContaining({
      id: 'millionseek', routable: true, supportsFunctionTools: true, toolRoutable: true
    })] });
  } finally {
    await sources.close();
  }
});

it('records a content-free ending, and a tool_calls ending without a call is an invalid sample for the shared gate', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const stopped = await source(transport({ completion: { ...answer(), usage: { prompt_tokens: 20, completion_tokens: 2, completion_tokens_details: { reasoning_tokens: 1 } } } })).complete(req(), AbortSignal.timeout(1000));
  expect(endingOf(stopped)).toEqual({ finish: 'stop', providerFinish: 'stop', toolCalls: false, reasoningTokens: 1 });
  expect(guardToolCalls(stopped, {})).toBe(stopped);
  const claimed = await source(transport({ completion: { ...answer(), choices: [{ message: { content: 'I will call it' }, finish_reason: 'tool_calls' }] } })).complete(req(), AbortSignal.timeout(1000));
  expect(endingOf(claimed)).toEqual({ finish: 'tool_calls', providerFinish: 'tool_calls', toolCalls: false });
  expect(() => guardToolCalls(claimed, {})).toThrow(expect.objectContaining({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } }));
});
