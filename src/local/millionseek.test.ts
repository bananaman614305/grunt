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
    // A provider hint wins; a daily-quota error without one waits for the midnight reset.
    const response = await createLocalApp(sources).request('http://localhost:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'millionseek', messages: req().messages })
    });
    if (hint) {
      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe(hint);
    } else {
      // An exhausted pool is a wait: Grunt answers 429, never 402.
      expect(response.status).toBe(429);
      expect((await response.json()).error.message).toContain('earliest reset in 9h');
    }
  } finally { await sources.close(); }
});
it.each([{ ...answer(), model: 'unverified' }, { ...answer(), usage: { prompt_tokens: 20, completion_tokens: 129 } }, { ...answer(), usage: { prompt_tokens: 20, completion_tokens: 2, cost: 1 } }])('rejects model, output-budget and charge attestation failures', async completion => {
  await recordDataSharingConsent(directory, ['millionseek']); await expect(source(transport({ completion })).complete(req(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
});
it('accepts only requested, schema-valid inert native function calls', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const call = { id: 'call-test', type: 'function', function: { name: 'record_probe', arguments: '{"marker":"ok"}' } };
  const completion = { ...answer(), choices: [{ message: { content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] };
  const request = { ...req(), tools: [{ type: 'function', function: { name: 'record_probe', parameters: { type: 'object', properties: { marker: { type: 'string' } }, required: ['marker'], additionalProperties: false } } }] };
  await expect(source(transport({ completion })).complete(request, AbortSignal.timeout(1000))).resolves.toMatchObject({ text: '', calls: [call] });
  call.function.arguments = '{"marker":42}'; await expect(source(transport({ completion })).complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
});
it('accepts every tool of a recorded Claude Code request', async () => {
  await recordDataSharingConsent(directory, ['millionseek']);
  const completion = { ...answer(), choices: [{ message: { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'Bash', arguments: '{"command":"echo hi"}' } }] }, finish_reason: 'tool_calls' }] };
  for (const index of [0, 1, 2] as const) {
    const fetcher = transport({ completion });
    await expect(source(fetcher).complete({ ...claudeCodeRequest(index, 'millionseek'), cwd: directory }, AbortSignal.timeout(1000))).resolves.toMatchObject({ calls: [{ function: { name: 'Bash' } }] });
    const sent = JSON.parse(String(fetcher.mock.calls.at(-1)![1]!.body));
    expect(sent.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(claudeCodeRequest(index).tools.map(t => (t as { function: { name: string } }).function.name));
  }
  // The completion is still validated against the Claude Code schema.
  completion.choices[0]!.message.tool_calls[0]!.function.arguments = '{"command":"echo hi","unknown":1}';
  await expect(source(transport({ completion })).complete({ ...claudeCodeRequest(0, 'millionseek'), cwd: directory }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'upstream' });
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
