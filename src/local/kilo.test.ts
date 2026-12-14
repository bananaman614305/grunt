import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { migratedAdapter } from './fixtures/declarative-transport.js';
import { claudeCodeRequest } from './fixtures/claude-code-tools.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Kilo, KILO_BEAM, KILO_CATALOG_CACHE_MS, KILO_IMAGE_MAX_BYTES, KILO_ORIGIN, KILO_TEXT_MAX_BYTES, verifyKiloAccess, verifyKiloCatalog, verifyKiloGrant } from './kilo.js';
import { recordDataSharingConsent } from './data-sharing.js';
import { writePrivateProviderGrant } from './provider-grant.js';
import { writeVaultEntry } from './vault.js';
import { beginSetupSession, readSetupSession } from './setup-session.js';
import { randomUUID } from 'node:crypto';
import { DiagnosticsStore } from './diagnostics.js';
import { withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent, DiagnosticSink } from './diagnostic-types.js';
import { buildRecoveryAudit } from '../recovery-audit.js';
import { createLocalApp } from './api.js';
import { Sources, endingOf, guardToolCalls } from './source.js';
import { clampMaxTokens } from './source-contract.js';
import type { SourceError } from './source.js';
import { cooldownsAfter } from './fixtures/rate-limit-cooldown.js';
import type { Completion, ModelRequest, Source, ToolCall } from './source.js';
import { RegistrySync } from './registry.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';
let directory: string;
const sources: Kilo[] = [];
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'grunt-kilo-')); await recordDataSharingConsent(directory, ['kilo']); });
afterEach(async () => { await Promise.all(sources.splice(0).map(source => source.close())); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });
const request = (): ModelRequest => ({ model: 'kilo', messages: [{ role: 'user', content: 'Hello' }], tools: [], cwd: '/tmp', stream: false });
const model = (id: string = KILO_FIXTURE_MODEL) => ({ id, isFree: true, pricing: { prompt: '0', completion: '0' }, context_length: 1048576, supported_parameters: ['tools', 'max_tokens'] });
const usage = () => ({ prompt_tokens: 20, completion_tokens: 5, cost: 0, cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 } });
const result = (patch: Record<string, unknown> = {}) => ({ model: KILO_FIXTURE_MODEL, choices: [{ message: { role: 'assistant', content: 'Hello.' } }], usage: usage(), ...patch });
const tool = { type: 'function', function: { name: 'nonce', parameters: { type: 'object', properties: { nonce: { type: 'string', const: 'synthetic' } }, required: ['nonce'], additionalProperties: false } } };
const call: ToolCall = { id: 'native_call', type: 'function', function: { name: 'nonce', arguments: '{"nonce":"synthetic"}' } };
function fixture(options: { models?: string[]; catalog?: unknown; catalogRows?: unknown[]; reflectionBeam?: boolean; infer?: (init?: RequestInit) => Response | Promise<Response>; timeout?: number; anonymous?: () => boolean } = {}) {
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: options.catalogRows ?? [options.catalog ?? model()] });
    if (String(url) === `${KILO_ORIGIN}/chat/completions`) return options.infer?.(init) ?? Response.json(result());
    throw new Error('Unexpected endpoint');
  });
  const pinned = options.reflectionBeam ? migratedAdapter('reflection-beam') : undefined;
  const pool = options.models ?? (pinned ? [pinned.model] : [KILO_FIXTURE_MODEL]);
  const id = pinned?.id ?? 'kilo';
  const registry = () => ({
    ...legacyKiloRegistry, modelScores: [{ family: 'Fixture', score: 100, aliases: pool }],
    adapters: [{ ...(pinned ?? legacyKiloRegistry.adapters.find(entry => entry.id === id)!), models: pool }]
  });
  const source = new Kilo({ directory, fetcher, registry, ...(pinned ? { pinned } : {}), ...(options.timeout ? { timeout: options.timeout } : {}), ...(options.anonymous ? { anonymous: options.anonymous } : {}) }); sources.push(source);
  return { source, fetcher, posts: () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST') };
}
it.each([true, false])('scores only choices conveyed in the Kilo POST (model supports tool choice: %s)', async supported => {
  const catalog = model();
  if (supported) catalog.supported_parameters.push('tool_choice');
  const named = (name: string) => ({ type: 'function', function: { name } });
  const tools = [tool, { ...tool, function: { ...tool.function, name: 'another' } }];
  const f = fixture({ catalog, infer: init => {
    const choice = JSON.parse(String(init?.body)).tool_choice;
    return Response.json(choice?.function ? result({ choices: [{ message: { content: '', tool_calls: [call] } }] }) : result());
  } });
  const pool = new Sources([f.source]), store = await DiagnosticsStore.open({ directory });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool);
  try {
    for (const choice of ['required', named('nonce'), named('another'), 'auto']) {
      const response = await app.request('http://localhost:8788/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...request(), tools, tool_choice: choice })
      });
      const expectedOk = choice === 'auto' || supported && typeof choice === 'object' && choice.function.name === 'nonce';
      expect(response.status).toBe(expectedOk ? 200 : 503);
      const wire = JSON.parse(String(f.posts().at(-1)?.[1]?.body));
      expect(wire.tool_choice).toEqual(supported && choice !== 'auto' ? choice : undefined);
    }
    const events = (await store.list()).events;
    const audit = buildRecoveryAudit(events, { since: 0, until: Date.now() + 1 }, undefined, undefined, [{ id: 'kilo' }]);
    expect(audit.toolTiers.adapters[0]).toMatchObject({ attempts: 4, expectedCalls: supported ? 3 : 0,
      toolCallPassRate: supported ? 1 / 3 : null, passRate: supported ? 0.5 : 0.25 });
  } finally { await pool.close(); await store.close(); }
});

it.each([false, true])('aborts a stalled Kilo stream after the first delta (client stream: %s)', async stream => {
  const f = fixture({ infer: () => new Response(new ReadableStream({
    start(controller) {
      const frame = { model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: 'Hello' } }] };
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
    }
  }), { headers: { 'content-type': 'text/event-stream' } }) });
  const pool = new Sources([f.source], undefined, new Set(), 50);
  try {
    await expect(pool.complete({ ...request(), stream }, AbortSignal.timeout(500))).rejects.toMatchObject({
      code: 'timeout', replay: 'safe', message: expect.stringContaining('was silent')
    });
    expect(f.posts()[0]?.[1]?.signal?.aborted).toBe(true);
  } finally { await pool.close(); }
});
it('uses only fixed anonymous Particle with no inherited key, and checks live free metadata before inference', async () => {
  vi.stubEnv('KILO_API_KEY', 'synthetic-unrelated-private-key'); const f = fixture();
  expect(await f.source.available()).toBe(true); expect(f.posts()).toHaveLength(0);
  expect(await f.source.complete({ ...request(), model: 'arbitrary-paid-alias', maxTokens: 10000 }, new AbortController().signal)).toEqual({ text: 'Hello.', inputTokens: 20, outputTokens: 5, free: true, servedModel: KILO_FIXTURE_MODEL });
  expect(f.fetcher.mock.calls.map(([url]) => url)).toEqual([`${KILO_ORIGIN}/models`, `${KILO_ORIGIN}/chat/completions`]);
  for (const [, init] of f.fetcher.mock.calls) { expect(init?.redirect).toBe('error'); expect(new Headers(init?.headers).has('authorization')).toBe(false); }
  expect(JSON.parse(f.posts()[0]![1]!.body as string)).toMatchObject({ model: KILO_FIXTURE_MODEL, max_tokens: 10000,
    stream: true, stream_options: { include_usage: true } });
});

it('probes Kilo without its saved grant until setup switches to account bootstrap', async () => {
  await writePrivateProviderGrant('kilo', { base_url: 'https://squire.test', token: 'synthetic' }, directory);
  const session = await beginSetupSession(directory, ['kilo'], { anonymousKilo: true });
  try {
    let anonymous = (await readSetupSession(directory))?.anonymousKilo === true;
    const f = fixture({ anonymous: () => anonymous });
    await expect(f.source.complete(request(), session.signal)).resolves.toMatchObject({ text: 'Hello.' });
    expect(f.posts().map(([url]) => url)).toEqual([`${KILO_ORIGIN}/chat/completions`]);
    await session.useKiloAccount();
    anonymous = (await readSetupSession(directory))?.anonymousKilo === true;
    await expect(f.source.complete(request(), session.signal)).rejects.toThrow();
    expect(f.posts().at(-1)?.[0]).toBe('https://squire.test/api/gateway/chat/completions');
  } finally { await session.close(); }
});
it('falls back to anonymous free access once Kilo rejects the saved token with HTTP 401', async () => {
  await writePrivateProviderGrant('kilo', { base_url: 'https://squire.test', token: 'revoked' }, directory);
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [model()] });
    if (String(url) === 'https://squire.test/api/gateway/chat/completions') return new Response(null, { status: 401 });
    if (String(url) === 'https://api.kilo.ai/api/gateway/chat/completions') {
      return new Headers(init?.headers).get('authorization') === 'Bearer working-key' ? Response.json(result()) : new Response(null, { status: 401 });
    }
    if (String(url) === `${KILO_ORIGIN}/chat/completions`) {
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return Response.json(result());
    }
    throw new Error('Unexpected endpoint');
  });
  const source = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher }); sources.push(source);
  const pool = new Sources([source]), store = await DiagnosticsStore.open({ directory });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool);
  const posts = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url]) => String(url));
  try {
    const response = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request()) });
    expect(response.status).toBe(200);
    expect(posts()).toEqual(['https://squire.test/api/gateway/chat/completions', `${KILO_ORIGIN}/chat/completions`]);
    // The request log keeps the rejected saved key even though the anonymous retry answered.
    const events = (await store.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
    expect(events.find(row => row.type === 'attempt.failure')).toMatchObject({ source: 'kilo', httpStatus: 401 });
    // Kilo stays routable, and status asks for a new sign-in.
    expect(pool.status().sources.find(row => row.id === 'kilo')).toMatchObject({
      routable: true, errorCode: 'logged_out', detail: expect.stringContaining('saved API key rejected; replace it with usegrunt vault set kilo')
    });
    // The rejected token is not resent on the next request.
    await expect(source.complete(request(), new AbortController().signal)).resolves.toMatchObject({ text: 'Hello.' });
    expect(posts().slice(2)).toEqual([`${KILO_ORIGIN}/chat/completions`]);
    // `usegrunt vault set kilo` saves a replacement key, which clears the prompt on the next check.
    await writeVaultEntry('kilo', { api_key: 'also-revoked', source: 'import' }, directory);
    expect(await pool.available(source)).toBe(true);
    expect(pool.status().sources.find(row => row.id === 'kilo')).not.toHaveProperty('errorCode');
    // A replacement that is also rejected still falls back anonymously and brings the prompt back.
    await expect(source.complete(request(), new AbortController().signal)).resolves.toMatchObject({ text: 'Hello.' });
    expect(posts().slice(3)).toEqual(['https://api.kilo.ai/api/gateway/chat/completions', `${KILO_ORIGIN}/chat/completions`]);
    expect(pool.status().sources.find(row => row.id === 'kilo')).toMatchObject({ errorCode: 'logged_out' });
    // A working replacement is used directly and clears the prompt.
    await writeVaultEntry('kilo', { api_key: 'working-key', source: 'import' }, directory);
    await expect(source.complete(request(), new AbortController().signal)).resolves.toMatchObject({ text: 'Hello.' });
    expect(posts().slice(5)).toEqual(['https://api.kilo.ai/api/gateway/chat/completions']);
    expect(pool.status().sources.find(row => row.id === 'kilo')).not.toHaveProperty('errorCode');
  } finally { await pool.close(); await store.close(); }
});
it('reports a Kilo HTTP 401 without a saved token as a sign-in problem, not a refusal', async () => {
  const f = fixture({ infer: () => new Response(null, { status: 401 }) });
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'logged_out', diagnostics: { httpStatus: 401 } });
});
it.each([
  { isFree: false }, { id: 'kilo-auto/free' }, { context_length: 127999 }, { pricing: { prompt: '0', completion: '0.01' } },
  { pricing: { prompt: '', completion: '0' } }, { pricing: { prompt: '0', completion: '0', request: '0.01' } }, { supported_parameters: ['max_tokens'] }
])('fails closed before inference when the free catalog changes (%j)', async patch => {
  const f = fixture({ catalog: { ...model(), ...patch } }); expect(await f.source.available()).toBe(false);
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'refused' }); expect(f.posts()).toHaveLength(0);
});
it('rejects missing or duplicate exact catalog rows', async () => {
  for (const data of [[], [model(), model()]]) await expect(verifyKiloAccess({ registry: () => legacyKiloRegistry, fetcher: async () => Response.json({ data }) })).rejects.toMatchObject({ code: 'refused' });
});
it('stays off under the setup opt-out before metadata or inference', async () => {
  await withDataSharingOptOut(async () => {
    const f = fixture(); expect(await f.source.available()).toBe(false);
    await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'refused' }); expect(f.fetcher).not.toHaveBeenCalled();
  });
});
it('honors the caller cap without raising it, and refuses invalid caps before the network', async () => {
  const f = fixture({ infer: () => Response.json(result({ usage: { ...usage(), completion_tokens: 1 } })) });
  await f.source.complete({ ...request(), maxTokens: 1 }, new AbortController().signal); expect(JSON.parse(f.posts()[0]![1]!.body as string).max_tokens).toBe(1);
  for (const maxTokens of [0, -1, 1.1, NaN]) await expect(f.source.complete({ ...request(), maxTokens }, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
  expect(f.posts()).toHaveLength(1);
});
it.each([
  { model: 'kilo-auto/free' }, { model: 'particle-ai/particle-1' }, { usage: { ...usage(), cost: 0.001 } },
  { usage: { ...usage(), cost_details: {} } }, { usage: { ...usage(), cost_details: { ...usage().cost_details, upstream_inference_cost: 1 } } },
  { usage: { ...usage(), completion_tokens: 5000 } }, { usage: { ...usage(), prompt_tokens: -1 } }
])('rejects unverified identity, charges and malformed usage without retrying (%j)', async patch => {
  const f = fixture({ infer: () => Response.json(result(patch)) });
  await expect(f.source.complete({ ...request(), maxTokens: 4000 }, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' }); expect(f.posts()).toHaveLength(1);
});
it('preserves native call IDs and validates arguments against the requested schema', async () => {
  const f = fixture({ infer: () => Response.json(result({ choices: [{ message: { content: null, tool_calls: [call] } }] })) });
  expect((await f.source.complete({ ...request(), tools: [tool] }, new AbortController().signal)).calls).toEqual([call]);
  expect(JSON.parse(String(f.posts()[0]![1]?.body))).not.toHaveProperty('max_tokens');
  const invalid = fixture({ infer: () => Response.json(result({ choices: [{ message: { content: null, tool_calls: [{ ...call, function: { ...call.function, arguments: '{"nonce":"wrong"}' } }] } }] })) });
  await expect(invalid.source.complete({ ...request(), tools: [tool] }, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
});
it('rejects unknown/duplicate/reused function calls', async () => {
  for (const calls of [[{ ...call, function: { ...call.function, name: 'invented' } }], [call, call]]) {
    const f = fixture({ infer: () => Response.json(result({ choices: [{ message: { content: null, tool_calls: calls } }] })) });
    await expect(f.source.complete({ ...request(), tools: [tool] }, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream' });
  }
});
it('rejects invalid schemas and uncorrelated results before any request', async () => {
  const f = fixture();
  for (const payload of [
    { ...request(), messages: [{ role: 'tool', content: 'invented', tool_call_id: 'invented' }] },
    { ...request(), tools: [{ type: 'web_search' }] },
    { ...request(), tools: [{ ...tool, function: { ...tool.function, parameters: { type: 'imaginary' } } }] }
  ]) await expect(f.source.complete(payload, new AbortController().signal)).rejects.toMatchObject({ code: 'refused' });
  expect(f.fetcher).not.toHaveBeenCalled();
});
it.each([
  ['request_tool_schema', () => ({ ...request(), tools: [{ ...tool, function: { ...tool.function, parameters: { type: 'imaginary' } } }] })],
  ['request_tools', () => ({ ...request(), messages: [{ role: 'tool', content: 'private uncorrelated result', tool_call_id: 'invented' }] })],
  ['request_body', () => ({ ...request(), maxTokens: 0 })],
  ['request_body', () => ({ ...request(), messages: [{ role: 'user', content: [] }] })],
  ['request_size', () => ({ ...request(), messages: [{ role: 'user', content: 'private request marker ' + 'x'.repeat(2 * 1024 * 1024) }] })]
] as const)('records only a fixed %s reason for local request refusals before the network', async (failureReason, makeRequest) => {
  const f = fixture();
  const pending = f.source.complete(makeRequest(), new AbortController().signal);
  await expect(pending).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason } });
  try { await pending; } catch (error) {
    expect((error as { diagnostics?: unknown }).diagnostics).toEqual({ failureReason });
    expect(JSON.stringify((error as { diagnostics?: unknown }).diagnostics)).not.toContain('private');
  }
  expect(f.fetcher).not.toHaveBeenCalled();
});
it('coalesces Responses parallel calls and preserves both correlated results on the native wire', async () => {
  let sent: Record<string, unknown> = {}; const f = fixture({ infer: init => { sent = JSON.parse(String(init?.body)); return Response.json(result()); } });
  const app = createLocalApp(new Sources([f.source]));
  const response = await app.request('http://localhost:8788/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'kilo', input: [
    { role: 'user', content: 'Use two results' },
    { type: 'function_call', call_id: 'a', name: 'nonce', arguments: '{"nonce":"synthetic"}' },
    { type: 'function_call', call_id: 'b', name: 'nonce', arguments: '{"nonce":"synthetic"}' },
    { type: 'function_call_output', call_id: 'a', output: 'result-a' },
    { type: 'function_call_output', call_id: 'b', output: 'result-b' }
  ] }) });
  expect(response.status).toBe(200); expect(sent.messages).toEqual([
    { role: 'user', content: 'Use two results' },
    { role: 'assistant', content: '', tool_calls: [{ ...call, id: 'a' }, { ...call, id: 'b' }] },
    { role: 'tool', content: 'result-a', tool_call_id: 'a' }, { role: 'tool', content: 'result-b', tool_call_id: 'b' }
  ]);
});
it('remaps a reused historical call ID only after its results completed, without mutating the request', async () => {
  let sent: ModelRequest['messages'] = []; const f = fixture({ infer: init => { sent = JSON.parse(String(init?.body)).messages; return Response.json(result()); } });
  // Metadata-only reproduction: separately completed turns reuse one call ID.
  const payload = { ...request(), messages: [
    { role: 'user', content: 'synthetic context' },
    { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', content: 'first synthetic result', tool_call_id: call.id },
    { role: 'assistant', content: '', tool_calls: [{ ...call, id: 'other_call' }] },
    { role: 'tool', content: 'other synthetic result', tool_call_id: 'other_call' },
    { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', content: 'second synthetic result', tool_call_id: call.id },
    { role: 'user', content: 'continue' }
  ] };
  const before = structuredClone(payload);
  await expect(f.source.complete(payload, new AbortController().signal)).resolves.toMatchObject({ text: 'Hello.' });
  expect(payload).toEqual(before);
  expect(sent[1]!.tool_calls![0]!.id).toBe(call.id);
  const repeatedId = sent[5]!.tool_calls![0]!.id;
  expect(repeatedId).not.toBe(call.id); expect(repeatedId).not.toBe('other_call');
  expect(sent[2]).toEqual({ role: 'tool', content: 'first synthetic result', tool_call_id: call.id });
  expect(sent[6]).toEqual({ role: 'tool', content: 'second synthetic result', tool_call_id: repeatedId });
});
it('reserves future original IDs and rejects responses reusing remapped history IDs', async () => {
  const payload = { ...request(), tools: [tool], messages: [
    { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', content: 'synthetic result one', tool_call_id: call.id },
    { role: 'assistant', content: '', tool_calls: [call] },
    { role: 'tool', content: 'synthetic result two', tool_call_id: call.id },
    { role: 'assistant', content: '', tool_calls: [{ ...call, id: 'grunt_call_1' }] },
    { role: 'tool', content: 'synthetic result three', tool_call_id: 'grunt_call_1' }
  ] };
  const sent: ModelRequest['messages'][] = [];
  const f = fixture({ infer: init => {
    const messages: ModelRequest['messages'] = JSON.parse(String(init?.body)).messages; sent.push(messages);
    return Response.json(result({ choices: [{ message: { content: null, tool_calls: [{ ...call, id: messages[2]!.tool_calls![0]!.id }] } }] }));
  } });
  await expect(f.source.complete(payload, new AbortController().signal)).rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_tools' } });
  expect(sent).toHaveLength(2); // Existing single malformed-call retry also remains guarded.
  expect(sent[0]![2]!.tool_calls![0]!.id).toBe('grunt_call_2');
  expect(sent[0]![3]!.tool_call_id).toBe('grunt_call_2');
  expect(sent[0]![4]!.tool_calls![0]!.id).toBe('grunt_call_1');
  expect(sent[1]).toEqual(sent[0]);
});
it.each([
  [{ role: 'assistant', content: '', tool_calls: [call, call] }, { role: 'tool', content: 'synthetic result', tool_call_id: call.id }],
  [{ role: 'assistant', content: '', tool_calls: [call] }, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: 'synthetic result', tool_call_id: call.id }],
  [{ role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: 'synthetic result', tool_call_id: 'orphan' }],
  [{ role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: 'synthetic result', tool_call_id: call.id }, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', content: 'synthetic orphan', tool_call_id: 'grunt_call_1' }],
  [{ role: 'assistant', content: '', tool_calls: [call] }],
  [{ role: 'assistant', content: '', tool_calls: [{ ...call, function: { ...call.function, arguments: 'null' } }] }, { role: 'tool', content: 'synthetic result', tool_call_id: call.id }]
])('still rejects ambiguous pending IDs and missing/orphan results before the network (%j)', async (...messages) => {
  const f = fixture();
  await expect(f.source.complete({ ...request(), messages }, new AbortController().signal)).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_tools' } });
  expect(f.fetcher).not.toHaveBeenCalled();
});
it('maps free rate limits to a bounded retry without trying another endpoint', async () => {
  const f = fixture({ infer: () => new Response('private upstream body', { status: 429, headers: { 'retry-after': '13' } }) });
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 13 }); expect(f.posts()).toHaveLength(1);
});
it.each([
  ['HTTP 429', () => new Response('private upstream body', { status: 429 })],
  ['HTTP 200 body 429', () => Response.json({ error: { message: 'rate limited', code: 429 } })],
  ['HTTP 200 stream 429', () => new Response('data: {"error":{"code":429}}\n\n', { headers: { 'content-type': 'text/event-stream' } })]
])('backs off a Kilo %s without Retry-After', async (_label, limited) => {
  const f = fixture({ infer: limited });
  const failures: SourceError[] = [];
  for (let i = 0; i < 3; i++) {
    const failure = await f.source.complete(request(), new AbortController().signal).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'quota', retryAfter: undefined, rateLimited: true, failureCause: 'transient' });
    failures.push(failure as SourceError);
  }
  expect(await cooldownsAfter('kilo', failures)).toEqual([60, 120, 240]);
});
it.each([
  ['upstream', 'response_body', () => new Response('private upstream body', { headers: { 'content-length': '999999999' } })],
  ['upstream', 'response_json', () => new Response('private malformed JSON')],
  ['upstream', 'response_choices', () => Response.json(result({ choices: [] }))],
  ['upstream', 'response_content', () => Response.json(result({ choices: [{ message: { content: 42 } }] }))],
  ['upstream', 'response_content', () => Response.json(result({ choices: [{ message: { content: '   ' } }] }))],
  ['upstream', 'response_tools', () => Response.json(result({ choices: [{ message: { tool_calls: [call] } }] }))],
  ['refused', 'completion_model', () => Response.json(result({ model: 'unverified' }))],
  ['refused', 'completion_billing', () => Response.json(result({ usage: { ...usage(), cost: 1 } }))],
  ['refused', 'completion_usage', () => Response.json(result({ usage: { ...usage(), completion_tokens: 5000 } }))],
  ['refused', 'refusal', () => Response.json(result({ choices: [{ message: { refusal: 'private upstream rationale' } }] }))]
] as const)('records bounded HTTP 200 failure metadata for %s %s', async (code, failureReason, infer) => {
  const f = fixture({ infer });
  const completion = f.source.complete({ ...request(), maxTokens: 4000 }, new AbortController().signal);
  await expect(completion).rejects.toHaveProperty('code', code);
  await expect(completion).rejects.toHaveProperty('diagnostics', {
    transport: 'http', endpointLabel: 'chat.completions', httpStatus: 200, failureReason
  });
  // An invalid function call is sampled once more; every other failure is final.
  expect(f.posts()).toHaveLength(failureReason === 'response_tools' ? 2 : 1);
});
it('sets a short tool cooldown after an empty Kilo tool reply while keeping text available', async () => {
  let now = Date.now();
  const f = fixture({ infer: init => JSON.parse(String(init?.body)).tools?.length
    ? Response.json(result({ choices: [{ message: { content: ' ' } }] })) : Response.json(result()) });
  const pool = new Sources([f.source], { registry: () => legacyKiloRegistry, now: () => now });
  try {
    await expect(pool.complete({ ...request(), model: 'grunt', tools: [tool] }, AbortSignal.timeout(2000))).rejects.toThrow();
    expect(pool.status().sources[0]?.retryAt).toBeGreaterThan(now);
    expect(pool.status().sources[0]?.toolRoutable).toBe(false);
    // Text turns remain available while the tool cooldown is active.
    await expect(pool.complete({ ...request(), model: 'grunt' }, AbortSignal.timeout(2000))).resolves.toMatchObject({ text: 'Hello.' });
    // After the 30s tool hold expires, automatic tool turns can test Kilo again.
    now += 31_000;
    await expect(pool.complete({ ...request(), model: 'grunt', tools: [tool] }, AbortSignal.timeout(2000))).rejects.toThrow();
    expect(f.posts()).toHaveLength(3);
  } finally { await pool.close(); }
});
it.each([null, 'partial answer'])('keeps usable truncated text and falls back only for empty truncation (%s)', async text => {
  const f = fixture({ infer: () => Response.json(result({ choices: [{ finish_reason: 'length', message: { content: text, tool_calls: [call] } }] })) });
  const backup = { id: 'backup', supportsFunctionTools: true, available: async () => true,
    complete: vi.fn(async () => ({ text: 'usable answer' })) };
  const pool = new Sources([f.source, backup]);
  const feedback = vi.fn();
  pool.setFeedback(feedback);
  const payload = { ...request(), model: 'grunt', maxTokens: 4096, tools: [tool], messages: [{ role: 'user', content: ' word'.repeat(35_000) }] };
  try {
    const response = await pool.complete(payload, AbortSignal.timeout(5000));
    if (text) {
      expect(response).toMatchObject({ text, finishReason: 'length' });
      expect(feedback.mock.calls.find(([id]) => id === 'kilo')?.at(-1)).toBe(true);
      expect(response.calls).toBeUndefined();
      expect(backup.complete).not.toHaveBeenCalled();
    } else {
      expect(response).toEqual({ text: 'usable answer' });
      expect(backup.complete).toHaveBeenCalledExactlyOnceWith(payload, expect.any(AbortSignal), expect.any(Function), expect.any(Function));
      await expect(pool.complete({ ...payload, model: f.source.id }, AbortSignal.timeout(5000)))
        .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'length', httpStatus: 200 } });
    }
    expect(JSON.parse(String(f.posts()[0]![1]?.body))).toMatchObject({ max_tokens: 4096, tools: [tool] });
  } finally { await pool.close(); }
});
it('bounds completion bytes and does not expose provider payloads', async () => {
  const f = fixture({ infer: () => new Response('private upstream body', { headers: { 'content-length': '999999999' } }) });
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toThrow('supported size');
  const broken = fixture({ infer: () => { throw new Error('synthetic-private-token'); } });
  await expect(broken.source.complete(request(), new AbortController().signal)).rejects.toThrow('Kilo request failed');
});
it('cancels catalog verification even when upstream cleanup stalls', async () => {
  const controller = new AbortController();
  const reading = Promise.withResolvers<void>(), cleanup = Promise.withResolvers<void>();
  const fetcher = async () => new Response(new ReadableStream({
    pull() { reading.resolve(); },
    cancel() { return cleanup.promise; }
  }, { highWaterMark: 0 }));
  const pending = verifyKiloCatalog({ fetcher, signal: controller.signal }).catch(error => error);
  await reading.promise;
  controller.abort();
  try {
    await expect(Promise.race([pending, new Promise(resolve => setTimeout(resolve, 250))])).resolves.toMatchObject({ code: 'cancelled' });
  } finally { cleanup.resolve(); }
});

it('reports an empty catalog body as an upstream JSON error', async () => {
  await expect(verifyKiloCatalog({ fetcher: async () => new Response('') })).rejects.toMatchObject({
    code: 'upstream', diagnostics: { failureReason: 'response_json' }
  });
});

it('cancels stalled response bodies without waiting for the upstream', async () => {
  const controller = new AbortController(), f = fixture({ infer: () => new Response(new ReadableStream({ start() {} })) });
  const pending = f.source.complete(request(), controller.signal); const rejected = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await vi.waitFor(() => expect(f.posts()).toHaveLength(1)); controller.abort(); await rejected;
});
it('enforces shutdown and deadlines even when the fetcher ignores abort', async () => {
  const fetcher = vi.fn<typeof fetch>(async () => new Promise<Response>(() => {}));
  const source = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher }); sources.push(source);
  const pending = source.complete(request(), new AbortController().signal), rejected = expect(pending).rejects.toMatchObject({ code: 'cancelled' });
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalled()); await source.close(); await rejected; expect(await source.available()).toBe(false);
  const timed = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher, timeout: 5 }); sources.push(timed);
  await expect(timed.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'timeout' });
});
it('asks once more when Particle samples an invalid function call, then reports a repeat', async () => {
  const bad = () => Response.json(result({ choices: [{ message: { content: null, tool_calls: [{ ...call, function: { ...call.function, arguments: '{"nonce":"wrong"}' } }] } }] }));
  const good = () => Response.json(result({ choices: [{ message: { content: null, tool_calls: [call] } }] }));
  const replies = [bad, good];
  const recovered = fixture({ infer: () => replies.shift()!() });
  await expect(recovered.source.complete({ ...request(), tools: [tool] }, new AbortController().signal)).resolves.toMatchObject({ calls: [call] });
  expect(recovered.posts()).toHaveLength(2);
  const repeated = fixture({ infer: bad });
  await expect(repeated.source.complete({ ...request(), tools: [tool] }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_tools' } });
  expect(repeated.posts()).toHaveLength(2);
});
const endingReply = (finish: unknown, message: Record<string, unknown>, usagePatch: Record<string, unknown> = {}, served = KILO_FIXTURE_MODEL) =>
  Response.json(result({ model: served, choices: [{ finish_reason: finish, message: { role: 'assistant', ...message } }], usage: { ...usage(), ...usagePatch } }));
const route = (reflectionBeam: boolean) => ({ reflectionBeam, ...(reflectionBeam ? { catalog: model(KILO_BEAM) } : {}) });
it.each([false, true])('records a content-free ending for a normal text stop and keeps it a normal reply (reflection beam %s)', async reflectionBeam => {
  await recordDataSharingConsent(directory, ['reflection-beam']);
  const f = fixture({ ...route(reflectionBeam), infer: () => endingReply('stop', { content: 'Done, no call needed.' }, { completion_tokens_details: { reasoning_tokens: 3 } }, reflectionBeam ? KILO_BEAM : KILO_FIXTURE_MODEL) });
  const reply = await f.source.complete({ ...request(), tools: [tool] }, new AbortController().signal);
  expect(reply.text).toBe('Done, no call needed.'); expect(reply.calls).toBeUndefined();
  expect(endingOf(reply)).toEqual({ finish: 'stop', providerFinish: 'stop', toolCalls: false, reasoningTokens: 3 });
  expect(guardToolCalls(reply, {})).toBe(reply);
  expect(f.posts()).toHaveLength(1);
});
it('records a tool-call ending with its parsed call, and an unknown finish as other', async () => {
  const f = fixture({ infer: () => endingReply('tool_calls', { content: null, tool_calls: [call] }) });
  expect(endingOf(await f.source.complete({ ...request(), tools: [tool] }, new AbortController().signal))).toEqual({ finish: 'tool_calls', providerFinish: 'tool_calls', toolCalls: true });
  const g = fixture({ infer: () => endingReply('PRIVATE_NEW_REASON', { content: 'ok' }) });
  expect(endingOf(await g.source.complete(request(), new AbortController().signal))).toEqual({ finish: 'other', toolCalls: false });
});
it.each([false, true])('treats a tool_calls or function_call ending without a parsed call as an invalid sample, retried once then reported as response_tools (reflection beam %s)', async reflectionBeam => {
  await recordDataSharingConsent(directory, ['reflection-beam']);
  const served = reflectionBeam ? KILO_BEAM : KILO_FIXTURE_MODEL;
  const cases: [string, () => Response][] = [
    ['tool_calls with markup text', () => endingReply('tool_calls', { content: '<tool_call>{"name":"nonce"}</tool_call>' }, {}, served)],
    ['tool_calls with empty call list', () => endingReply('tool_calls', { content: 'I will call it', tool_calls: [] }, {}, served)],
    ['tool_calls with no text', () => endingReply('tool_calls', { content: null }, {}, served)],
    ['function_call finish with text', () => endingReply('function_call', { content: 'Calling now' }, {}, served)],
    ['legacy function_call object with text', () => endingReply('stop', { content: 'Calling now', function_call: { name: 'nonce', arguments: '{"nonce":"synthetic"}' } }, {}, served)]
  ];
  for (const [name, infer] of cases) {
    const f = fixture({ ...route(reflectionBeam), infer });
    await expect(f.source.complete({ ...request(), tools: [tool] }, new AbortController().signal), name).rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_tools', httpStatus: 200 } });
    expect(f.posts(), name).toHaveLength(2);
  }
});
it('recovers when the retry after a tool-call ending without a call returns the call', async () => {
  const replies = [() => endingReply('tool_calls', { content: 'about to call' }), () => endingReply('tool_calls', { content: null, tool_calls: [call] })];
  const f = fixture({ infer: () => replies.shift()!() });
  await expect(f.source.complete({ ...request(), tools: [tool] }, new AbortController().signal)).resolves.toMatchObject({ calls: [call] });
});
const rotation = () => [model('kilo-auto/free'), model('nvidia/nemotron-3.5-lightning:free'), { ...model('vendor/paid:free'), isFree: false }, model(KILO_BEAM), model('fixture/second:free'), model(), model('openrouter/free')];
const sentModel = (init?: RequestInit) => JSON.parse(String(init?.body)).model as string;
it('allows only the configured model by default and refuses a retired pinned route', async () => {
  const fetcher = async () => Response.json({ data: rotation() });
  expect(await verifyKiloAccess({ fetcher, registry: () => legacyKiloRegistry })).toEqual([KILO_FIXTURE_MODEL]);
  await expect(verifyKiloAccess({ fetcher, pinned: migratedAdapter('reflection-beam') })).rejects.toMatchObject({ code: 'refused' });
});
it.each([false, true])('revokes a cached live model after registry sync (empty feed %s)', async empty => {
  const previous = structuredClone(legacyKiloRegistry);
  previous.adapters = previous.adapters.filter(adapter => adapter.id === 'kilo');
  previous.published = new Date(Date.parse(previous.published) + 60_000).toISOString();
  const next = structuredClone(previous);
  next.published = new Date(Date.parse(previous.published) + 1).toISOString();
  if (empty) {
    next.adapters = [];
    next.retired = [...(next.retired ?? []), 'kilo'];
  } else {
    next.modelScores = next.modelScores!.filter(family => family.family !== 'Particle 1' && !family.aliases?.includes(KILO_FIXTURE_MODEL));
    delete next.adapters[0]!.model;
    next.adapters[0]!.models = ['qwen/qwen4-max:free'];
  }
  let deployed = previous;
  const sync = new RegistrySync({ directory, fetcher: async () => Response.json(deployed) });
  const fetcher = vi.fn<typeof fetch>(async (url) => String(url).endsWith('/models')
    ? Response.json({ data: [model()] }) : Response.json(result()));
  const source = new Kilo({ directory, registry: () => sync.current, fetcher });
  sources.push(source);
  await sync.sync();
  expect(sync.current.adapters).toHaveLength(1);
  expect(await source.available()).toBe(true);
  deployed = next;
  await sync.sync();
  expect(sync.current.published).toBe(next.published);
  await expect(source.complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher.mock.calls.every(([url]) => String(url).endsWith('/models'))).toBe(true);
  await sync.close();
});
it('refuses before inference when admission changes during account selection', async () => {
  const registry = structuredClone(legacyKiloRegistry);
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models')
    ? Response.json({ data: [model()] }) : Response.json(result()));
  const source = new Kilo({ directory, registry: () => registry, fetcher, anonymous: () => {
    registry.adapters = registry.adapters.filter(entry => entry.id !== 'kilo');
    return true;
  } });
  sources.push(source);
  await expect(source.complete(request(), AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
  expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([`${KILO_ORIGIN}/models`]);
});
it.each([true, false])('refuses an unvetted catalog before inference (tools %s)', async withTools => {
  const f = fixture({ catalogRows: [model('recursive/flint-v1.1:free'), model('nvidia/nemotron-3.5-lightning:free')] });
  await expect(f.source.complete({ ...request(), tools: withTools ? [tool] : [] }, AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'refused' });
  expect(f.posts()).toHaveLength(0);
});
it('forwards reasoning effort on Kilo models supporting reasoning and throttles deep tool-continuation turns to low unless none', async () => {
  const reasoningModel = { ...model(KILO_FIXTURE_MODEL), supported_parameters: ['tools', 'max_tokens', 'reasoning'] };
  const plainModel = { ...model('nvidia/nemotron-3.5-lightning:free'), supported_parameters: ['tools', 'max_tokens'] };
  const f = fixture({ catalogRows: [reasoningModel], infer: init => Response.json(result({ model: sentModel(init) })) });
  // Initial turn keeps explicit high reasoning effort.
  await f.source.complete({ ...request(), model: 'grunt', tools: [tool], reasoningEffort: 'high' }, new AbortController().signal);
  expect(JSON.parse(String(f.posts().at(-1)![1]?.body)).reasoning).toEqual({ effort: 'high' });

  // Explicit 'none' forwards { enabled: false }.
  await f.source.complete({ ...request(), model: 'grunt', tools: [tool], reasoningEffort: 'none' }, new AbortController().signal);
  expect(JSON.parse(String(f.posts().at(-1)![1]?.body)).reasoning).toEqual({ enabled: false });

  // Deep tool continuation (> 8 messages ending in role 'tool') throttles automatic grunt turns to low unless none.
  const deepMessages: ModelRequest['messages'] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'task' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'r2' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c3', content: 'r3' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c4', content: 'r4' }
  ];
  await f.source.complete({ ...request(), model: 'grunt', messages: deepMessages, tools: [tool], reasoningEffort: 'high' }, new AbortController().signal);
  expect(JSON.parse(String(f.posts().at(-1)![1]?.body)).reasoning).toEqual({ effort: 'low' });
  await f.source.complete({ ...request(), model: 'grunt', messages: deepMessages, tools: [tool] }, new AbortController().signal);
  expect(JSON.parse(String(f.posts().at(-1)![1]?.body)).reasoning).toEqual({ effort: 'low' });
  await f.source.complete({ ...request(), model: 'grunt', messages: deepMessages, tools: [tool], reasoningEffort: 'none' }, new AbortController().signal);
  expect(JSON.parse(String(f.posts().at(-1)![1]?.body)).reasoning).toEqual({ enabled: false });

  // Models without 'reasoning' in supported_parameters omit reasoning on the wire.
  const plain = fixture({ models: [plainModel.id], catalogRows: [plainModel], infer: init => Response.json(result({ model: sentModel(init) })) });
  await plain.source.complete({ ...request(), model: 'grunt', messages: deepMessages, tools: [tool], reasoningEffort: 'high' }, new AbortController().signal);
  expect(JSON.parse(String(plain.posts().at(-1)![1]?.body))).not.toHaveProperty('reasoning');
});
const promoted = [KILO_FIXTURE_MODEL, 'fixture/second:free', 'nvidia/nemotron-3.5-lightning:free'];
it('prefers Particle when an older Kilo registry lists Flint first', async () => {
  const flint = model('recursive/flint-v1.1:free');
  const particle = model();
  const f = fixture({
    models: [flint.id, particle.id],
    catalogRows: [flint, particle],
    infer: init => Response.json(result({ model: sentModel(init) }))
  });
  await expect(f.source.complete(request(), AbortSignal.timeout(3000)))
    .resolves.toMatchObject({ servedModel: particle.id });
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([particle.id]);
});

it('keeps the free Kilo model that answered after a server error on Particle', async () => {
  const f = fixture({ models: promoted, catalogRows: rotation(), infer: init => sentModel(init) === KILO_FIXTURE_MODEL
    ? new Response('private upstream body', { status: 503 }) : Response.json(result({ model: sentModel(init) })) });
  await expect(f.source.complete(request(), new AbortController().signal)).resolves.toMatchObject({ text: 'Hello.' });
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([KILO_FIXTURE_MODEL, 'fixture/second:free']);
  await f.source.complete(request(), new AbortController().signal);
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([KILO_FIXTURE_MODEL, 'fixture/second:free', 'fixture/second:free']);
});
it('moves on when a model reports a server error or answers as another model', async () => {
  const lightning = 'nvidia/nemotron-3.5-lightning:free';
  const f = fixture({ models: promoted, catalogRows: rotation(), infer: init => sentModel(init) === KILO_FIXTURE_MODEL ? new Response('private upstream body', { status: 503 })
    : sentModel(init) === 'fixture/second:free' ? Response.json(result()) : Response.json(result({ model: lightning })) });
  await expect(f.source.complete(request(), new AbortController().signal)).resolves.toMatchObject({ text: 'Hello.' });
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([KILO_FIXTURE_MODEL, 'fixture/second:free', lightning]);
  const refused = fixture({ models: promoted, catalogRows: rotation(), infer: () => Response.json(result({ model: 'unverified' })) });
  await expect(refused.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'completion_model' } });
  expect(refused.posts()).toHaveLength(3);
});
it.each([
  ['a client error', () => new Response(null, { status: 400 })],
  ['an invalid completion', () => Response.json(result({ choices: [] }))],
  ['a charged frame naming another model', () => new Response('data: {"model":"unexpected","usage":{"cost":1}}\n\n', {
    headers: { 'content-type': 'text/event-stream' }
  })],
  ['a billed completion', () => Response.json(result({ usage: { ...usage(), cost: 1 } }))]
] as const)('does not move on after %s', async (_name, infer) => {
  const f = fixture({ models: promoted, catalogRows: rotation(), infer });
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toThrow(); expect(f.posts()).toHaveLength(1);
});
it('does not move on after a request timeout', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/models')) return Response.json({ data: rotation() });
    queueMicrotask(() => deadline.abort());
    return new Promise<Response>(() => {});
  });
  const source = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher }); sources.push(source);
  await expect(source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'timeout' });
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});
it('stops the Kilo rotation on a gateway rate limit and lets the pool fall back', async () => {
  let cancelled = false;
  const f = fixture({ models: promoted, catalogRows: rotation(), infer: () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 429, headers: { 'ratelimit-reset': '600' } }) });
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'quota', retryAfter: 600 });
  expect(cancelled).toBe(true);
  let catalogCancelStarted = false;
  const pendingCancel = new ReadableStream({ cancel() { catalogCancelStarted = true; return new Promise(() => {}); } });
  await expect(verifyKiloCatalog({ fetcher: async () => new Response(pendingCancel, { status: 429, headers: { 'retry-after': '12' } }), signal: AbortSignal.timeout(150) })).rejects.toMatchObject({ code: 'quota', retryAfter: 12 });
  expect(catalogCancelStarted).toBe(true);
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([KILO_FIXTURE_MODEL]);
  const next: Source = { id: 'next', supportsFunctionTools: true, available: async () => true, complete: async (): Promise<Completion> => ({ text: 'fallback' }) };
  const pool = new Sources([f.source, next]);
  await expect(pool.complete({ ...request(), model: 'grunt' }, new AbortController().signal)).resolves.toMatchObject({ text: 'fallback' });
  expect(pool.status().sources.find(source => source.id === 'kilo')).toMatchObject({ errorCode: 'quota' });
});
it.each([
  [[429, 503, 503], 1],
  [[503, 429, 503], 2],
  [[503, 200, 429], 3]
] as const)('reports the quota failure as soon as the rotation encounters it %j', async (statuses, requests) => {
  let attempt = 0;
  const f = fixture({ models: promoted, catalogRows: rotation(), infer: () => {
    const status = statuses[attempt++]!;
    return status === 200 ? Response.json(result({ model: 'unverified' }))
      : new Response(null, { status, headers: { 'retry-after': '28800' } });
  } });
  const completion = f.source.complete(request(), new AbortController().signal);
  await expect(completion).rejects.toMatchObject({ code: 'quota', diagnostics: { httpStatus: 429 }, retryAfter: 28800 });
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual(promoted.slice(0, requests));
});
it('keeps the Reflection Beam route on its single model', async () => {
  await recordDataSharingConsent(directory, ['reflection-beam']);
  const f = fixture({ reflectionBeam: true, catalogRows: rotation(), infer: () => new Response(null, { status: 429 }) });
  await expect(f.source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'quota' });
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([KILO_BEAM]);
});
it.each([false, true])('accepts every tool of a recorded Claude Code request and forwards them unchanged (reflection-beam %s)', async reflectionBeam => {
  const tools = claudeCodeRequest(0).tools;
  await recordDataSharingConsent(directory, ['reflection-beam']);
  for (const index of [0, 1, 2] as const) {
    const f = fixture({ reflectionBeam, ...(reflectionBeam ? { catalogRows: rotation() } : {}), infer: init => Response.json(result({ model: sentModel(init) })) });
    await expect(f.source.complete(claudeCodeRequest(index, 'kilo'), new AbortController().signal)).resolves.toMatchObject({ text: expect.any(String) });
    expect(JSON.parse(f.posts()[0]![1]!.body as string).tools).toEqual(tools);
  }
});

it('caches verified /models metadata for 60s while preserving exact model and zero-cost checks on every completion', async () => {
  let now = 1_000_000;
  let billed = false;
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (String(url) === `${KILO_ORIGIN}/models`) return Response.json({ data: [model()] });
    return Response.json(result(billed ? { usage: { ...usage(), cost: 0.01 } } : {}));
  });
  const source = new Kilo({ registry: () => legacyKiloRegistry, directory, fetcher, now: () => now });
  sources.push(source);
  const modelGets = () => fetcher.mock.calls.filter(([url]) => String(url) === `${KILO_ORIGIN}/models`).length;

  expect(await source.available()).toBe(true);
  await source.complete(request(), new AbortController().signal);
  now += KILO_CATALOG_CACHE_MS - 1;
  await source.complete(request(), new AbortController().signal);
  expect(modelGets()).toBe(1);

  // After 60s the catalog refreshes.
  now += 1;
  await source.complete(request(), new AbortController().signal);
  expect(modelGets()).toBe(2);

  // Billing verification still runs on every completion and invalidates the catalog cache.
  billed = true;
  await expect(source.complete(request(), new AbortController().signal)).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'completion_billing' } });
  billed = false;
  await source.complete(request(), new AbortController().signal);
  expect(modelGets()).toBe(3);
});

const visionModel = (id: string = KILO_FIXTURE_MODEL, extra: Record<string, unknown> = {}) => ({
  ...model(id),
  architecture: { input_modalities: ['text', 'image'] },
  ...extra
});
const imageMessage = (data = 'AAAA') => ({
  role: 'user',
  content: [
    { type: 'text' as const, text: 'Describe this image' },
    { type: 'image_url' as const, image_url: { url: `data:image/png;base64,${data}` } }
  ]
});

it('discovers only verified $0 :free vision models from architecture.input_modalities and rejects text-only or paid vision models', async () => {
  const ling = 'inclusionai/ling-3.2-flash:free';
  const nemotronVl = 'nvidia/nemotron-3.5-super-vl:free';
  const rows = [
    visionModel(ling),
    { ...model('nvidia/nemotron-3.5-lightning:free'), architecture: { input_modalities: ['text'] } },
    visionModel('vendor/paid-vision:free', { isFree: false }),
    visionModel('vendor/billed-image:free', { pricing: { prompt: '0', completion: '0', image: '0.001' } }),
    visionModel('vendor/nonfree-suffix', { isFree: true }),
    visionModel(KILO_BEAM), // Reflection Beam stays text-only even if catalog lists image.
    visionModel(KILO_FIXTURE_MODEL, { pricing: { prompt: '0', completion: '0', image: '0' } }),
    visionModel(nemotronVl, { architecture: { input_modalities: ['text', 'image', 'video'] } })
  ];
  const fetcher = async () => Response.json({ data: rows });
  const models = [KILO_FIXTURE_MODEL, ling, nemotronVl];
  const registry = () => ({ ...legacyKiloRegistry, modelScores: [{ family: 'Vision fixtures', score: 100, aliases: models }],
    adapters: [{ ...legacyKiloRegistry.adapters.find(entry => entry.id === 'kilo')!, models }] });
  const catalog = await verifyKiloCatalog({ fetcher, registry });
  expect(catalog.models).toEqual(models);
  expect(catalog.imageModels).toEqual([KILO_FIXTURE_MODEL, ling, nemotronVl]);
  expect(await verifyKiloAccess({ fetcher, registry, imageInput: true })).toEqual([KILO_FIXTURE_MODEL, ling, nemotronVl]);
  await expect(verifyKiloCatalog({ fetcher, pinned: migratedAdapter('reflection-beam') })).rejects.toMatchObject({ code: 'refused' });
  await expect(verifyKiloAccess({ registry: () => legacyKiloRegistry, fetcher: async () => Response.json({ data: [model(KILO_FIXTURE_MODEL), visionModel('vendor/paid:free', { isFree: false })] }), imageInput: true }))
    .rejects.toMatchObject({ code: 'refused' });
});

it('routes image requests on kilo only to verified free vision models, forwards multimodal parts, and keeps reflection-beam text-only', async () => {
  const ling = 'inclusionai/ling-3.2-flash:free';
  const textOnly = 'nvidia/nemotron-3.5-lightning:free';
  const rows = [
    { ...model(textOnly), architecture: { input_modalities: ['text'] } },
    visionModel(KILO_FIXTURE_MODEL),
    visionModel(ling),
    visionModel('vendor/paid-vl:free', { isFree: false }),
    visionModel('vendor/image-cost:free', { pricing: { prompt: '0', completion: '0', image: '0.01' } }),
    model(KILO_BEAM)
  ];
  let sentBody: Record<string, unknown> = {};
  const f = fixture({
    models: [KILO_FIXTURE_MODEL, ling, textOnly], catalogRows: rows,
    infer: init => {
      sentBody = JSON.parse(String(init?.body));
      if (sentBody.model === KILO_FIXTURE_MODEL) return new Response('temporarily unavailable', { status: 503 });
      return Response.json(result({ model: sentBody.model as string }));
    }
  });
  // Even if a text-only model became preferred earlier, an image request skips it and tries only verified vision models.
  await expect(f.source.complete({ ...request(), messages: [imageMessage()], imageInput: true }, new AbortController().signal))
    .resolves.toMatchObject({ servedModel: ling, free: true, text: 'Hello.' });
  expect(f.posts().map(([, init]) => sentModel(init))).toEqual([KILO_FIXTURE_MODEL, ling]);
  expect(sentBody.messages).toEqual([imageMessage()]);

  // When no free vision model is verified in the catalog, kilo refuses cleanly without posting.
  const noVision = fixture({ catalogRows: [{ ...model(KILO_FIXTURE_MODEL), architecture: { input_modalities: ['text'] } }, visionModel('vendor/paid-vl:free', { isFree: false })] });
  await expect(noVision.source.complete({ ...request(), messages: [imageMessage()], imageInput: true }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_body' } });
  expect(noVision.posts()).toHaveLength(0);

  // Reflection Beam remains strictly text-only and refuses before hitting the network.
  await recordDataSharingConsent(directory, ['reflection-beam']);
  const beam = fixture({ reflectionBeam: true, catalogRows: [visionModel(KILO_BEAM)] });
  await expect(beam.source.complete({ ...request(), model: 'reflection-beam', messages: [imageMessage()], imageInput: true }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_body' } });
  expect(beam.fetcher).not.toHaveBeenCalled();
});

it('allows larger bounded payloads for image requests on kilo while keeping text-only requests capped at 2 MiB', async () => {
  const f = fixture({ catalogRows: [visionModel(KILO_FIXTURE_MODEL)] });
  // 3 MiB base64 image exceeds the 2 MiB text cap but fits within KILO_IMAGE_MAX_BYTES.
  const mediumImage = 'A'.repeat(3 * 1024 * 1024);
  await expect(f.source.complete({ ...request(), messages: [imageMessage(mediumImage)], imageInput: true }, new AbortController().signal))
    .resolves.toMatchObject({ servedModel: KILO_FIXTURE_MODEL, free: true });
  expect(f.posts()).toHaveLength(1);
  // Over KILO_IMAGE_MAX_BYTES is still rejected locally before the network.
  const hugeImage = 'A'.repeat(KILO_IMAGE_MAX_BYTES + 1024);
  await expect(f.source.complete({ ...request(), messages: [imageMessage(hugeImage)], imageInput: true }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_size' } });
  expect(f.posts()).toHaveLength(1);
  // Text-only stays capped at KILO_TEXT_MAX_BYTES.
  await expect(f.source.complete({ ...request(), messages: [{ role: 'user', content: 'x'.repeat(KILO_TEXT_MAX_BYTES + 1) }] }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_size' } });
  expect(f.posts()).toHaveLength(1);
});

it('accepts trailing empty-string content on a post-finish usage SSE chunk while still rejecting non-empty content after finish', async () => {
  const nemotronVl = 'nvidia/nemotron-3.5-super-vl:free';
  const sse = (frames: unknown[]) => frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  const good = fixture({
    models: [nemotronVl], catalogRows: [visionModel(nemotronVl)],
    infer: () => new Response(sse([
      { model: nemotronVl, choices: [{ index: 0, delta: { content: 'Green', role: 'assistant' }, finish_reason: null }] },
      { model: nemotronVl, choices: [{ index: 0, delta: { content: '', role: 'assistant' }, finish_reason: 'stop' }] },
      { model: nemotronVl, choices: [{ index: 0, delta: { content: '', role: 'assistant' }, finish_reason: 'stop' }], usage: usage() }
    ]), { headers: { 'content-type': 'text/event-stream' } })
  });
  await expect(good.source.complete({ ...request(), messages: [imageMessage()], imageInput: true }, new AbortController().signal))
    .resolves.toMatchObject({ servedModel: nemotronVl, free: true, text: 'Green' });

  const bad = fixture({
    models: [nemotronVl], catalogRows: [visionModel(nemotronVl)],
    infer: () => new Response(sse([
      { model: nemotronVl, choices: [{ index: 0, delta: { content: 'Green', role: 'assistant' }, finish_reason: 'stop' }] },
      { model: nemotronVl, choices: [{ index: 0, delta: { content: 'extra', role: 'assistant' }, finish_reason: 'stop' }], usage: usage() }
    ]), { headers: { 'content-type': 'text/event-stream' } })
  });
  await expect(bad.source.complete({ ...request(), messages: [imageMessage()], imageInput: true }, new AbortController().signal))
    .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'response_content' } });
});

it('detects Kilo HTTP 200 error envelopes and required-tool semantic lies, prefers tool_choice models, and fails over', async () => {
  // 1. HTTP 200 JSON error envelope rotates away from a failing model and classifies cleanly (not completion_model).
  const errFixture = fixture({
    models: promoted, catalogRows: [model(KILO_FIXTURE_MODEL), model('nvidia/nemotron-3.5-lightning:free')],
    infer: init => {
      const m = sentModel(init);
      if (m === KILO_FIXTURE_MODEL) return Response.json({ error: { message: 'upstream provider error', code: 502 } });
      return Response.json(result({ model: m, choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [call] } }] }));
    }
  });
  await expect(errFixture.source.complete({ ...request(), model: 'grunt', tools: [tool] }, AbortSignal.timeout(3000)))
    .resolves.toMatchObject({ servedModel: 'nvidia/nemotron-3.5-lightning:free', calls: [call] });
  expect(errFixture.posts().map(([, init]) => sentModel(init))).toEqual([KILO_FIXTURE_MODEL, 'nvidia/nemotron-3.5-lightning:free']);

  // 2. When expectedFunctionCall is set, Kilo prioritizes tool_choice-capable models ahead of non-tool_choice models (like flint-v1.1).
  const flintNoChoice = model('recursive/flint-v1.1:free');
  const particleWithChoice = { ...model(KILO_FIXTURE_MODEL), supported_parameters: ['tools', 'max_tokens', 'tool_choice'] };
  const choiceFixture = fixture({
    models: [flintNoChoice.id, KILO_FIXTURE_MODEL], catalogRows: [flintNoChoice, particleWithChoice],
    infer: init => Response.json(result({ model: sentModel(init), choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [call] } }] }))
  });
  await expect(choiceFixture.source.complete({ ...request(), model: 'grunt', tools: [tool], expectedFunctionCall: {} }, AbortSignal.timeout(3000)))
    .resolves.toMatchObject({ servedModel: KILO_FIXTURE_MODEL, calls: [call] });
  expect(sentModel(choiceFixture.posts()[0]![1])).toBe(KILO_FIXTURE_MODEL);

  // 3. Public HTTP request-path coverage: both automatic routing failover AND explicit provider error
  //    enforce required/named tool_choice (including non-empty length-truncated replies without a valid call)
  //    while preserving tool_choice: auto text completions.
  for (const [label, kiloReply] of [
    ['plain text zero-tool stop', () => Response.json(result({ choices: [{ finish_reason: 'stop', message: { content: 'I will not call any tool.' } }] }))],
    ['non-empty length-truncated text without call', () => Response.json(result({ choices: [{ finish_reason: 'length', message: { content: 'Partial prose cut off at budget...' } }] }))],
    ['non-empty length-truncated malformed tool call', () => Response.json(result({ choices: [{ finish_reason: 'length', message: { content: 'Partial prose', tool_calls: [{ id: 'bad', type: 'function', function: { name: 'nonce', arguments: '{"nonce":' } }] } }] }))]
  ] as const) {
    const lyingKilo = fixture({
      catalog: { ...model(KILO_FIXTURE_MODEL), supported_parameters: ['tools', 'max_tokens', 'tool_choice'] },
      infer: kiloReply
    });
    const backup: Source = {
      id: 'numes',
      supportsFunctionTools: true,
      inferenceOnly: true,
      available: async () => true,
      complete: vi.fn(async () => ({ text: '', calls: [call] }))
    };
    const adapters = ['kilo', 'numes'].map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 0.5 }));
    const pool = new Sources([lyingKilo.source, backup], { registry: () => ({ ...legacyKiloRegistry, adapters }), random: () => 0 });
    const app = createLocalApp(pool);
    try {
      // Explicit provider selection rejects unfulfilled required/named tool calls (never HTTP 200 or ready).
      const explicitRes = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'kilo', cwd: '/tmp', messages: [{ role: 'user', content: label }], tools: [tool], tool_choice: { type: 'function', function: { name: 'nonce' } } })
      });
      // A named source is reached even right after a failure benched it, and its own failure is reported.
      expect(explicitRes.status, label).toBe(503);
      expect(pool.status().sources.find(s => s.id === 'kilo')?.state, label).toBe('error');
      expect(pool.status().sources.find(s => s.id === 'kilo')?.toolRoutable, label).toBe(false);
    } finally {
      await pool.close();
    }

    // Automatic routing fails over cleanly to healthy backup when primary returns unfulfilled/truncated required call.
    const autoKilo = fixture({
      catalog: { ...model(KILO_FIXTURE_MODEL), supported_parameters: ['tools', 'max_tokens', 'tool_choice'] },
      infer: kiloReply
    });
    const autoBackup: Source = {
      id: 'numes',
      supportsFunctionTools: true,
      inferenceOnly: true,
      available: async () => true,
      complete: vi.fn(async () => ({ text: '', calls: [call] }))
    };
    const autoPool = new Sources([autoKilo.source, autoBackup], { registry: () => ({ ...legacyKiloRegistry, adapters }), random: () => 0 });
    const autoApp = createLocalApp(autoPool);
    try {
      const autoRes = await autoApp.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: label }], tools: [tool], tool_choice: 'required' })
      });
      expect(autoRes.status, label).toBe(200);
      expect(autoRes.headers.get('X-Grunt-Source'), label).toBe('numes');
      expect((await autoRes.json() as { choices: [{ message: { tool_calls: ToolCall[] } }] }).choices[0].message.tool_calls).toEqual([call]);
      expect(autoBackup.complete).toHaveBeenCalledOnce();
    } finally {
      await autoPool.close();
    }
  }

  // 4. tool_choice: auto plain-text completions remain HTTP 200 on both explicit and automatic HTTP requests.
  const autoTextKilo = fixture({
    catalog: { ...model(KILO_FIXTURE_MODEL), supported_parameters: ['tools', 'max_tokens', 'tool_choice'] },
    infer: () => Response.json(result({ choices: [{ finish_reason: 'stop', message: { content: 'Done with plain text.' } }] }))
  });
  const textAdapters = ['kilo'].map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, fit: 'possible' as const, weight: 1 }));
  const textPool = new Sources([autoTextKilo.source], { registry: () => ({ ...legacyKiloRegistry, adapters: textAdapters }) });
  const textApp = createLocalApp(textPool);
  try {
    for (const modelName of ['grunt', 'kilo'] as const) {
      const res = await textApp.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelName, cwd: '/tmp', messages: [{ role: 'user', content: 'just reply' }], tools: [tool], tool_choice: 'auto' })
      });
      expect(res.status, modelName).toBe(200);
      expect((await res.json() as { choices: [{ message: { content: string } }] }).choices[0].message.content).toBe('Done with plain text.');
    }
  } finally {
    await textPool.close();
  }
});
it('admits a model on the first catalog read that reaches the 128K floor', async () => {
  const rows = [{ ...model(), context_length: 127999 }];
  const f = fixture({ catalogRows: rows });
  const start = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
  try {
    expect(await f.source.available()).toBe(false);
    rows[0]!.context_length = 128000;
    clock.mockReturnValue(start + KILO_CATALOG_CACHE_MS + 1);
    expect(await f.source.available()).toBe(true);
  } finally { clock.mockRestore(); }
});

it('clamps outgoing max_tokens and attempt diagnostics against per-model live catalog limits', async () => {
  const capped = fixture({
    catalog: { ...model(), context_length: 128000, top_provider: { max_completion_tokens: 16384 } }
  });
  const events: DiagnosticEvent[] = [];
  const sink: DiagnosticSink = { record: event => events.push(event), setQueuePosition: () => {}, setAttemptProgress: () => {} };
  await withDiagnosticContext({ requestId: randomUUID(), kind: 'user', attemptId: randomUUID(), sink }, () =>
    capped.source.complete({ ...request(), maxTokens: 65536 }, AbortSignal.timeout(1000)));
  expect(JSON.parse(String(capped.posts()[0]![1]!.body)).max_tokens).toBe(16384);
  const dispatch = events.find(event => event.type === 'attempt.dispatch');
  expect(dispatch?.maxOutputTokens).toBe(16384);

  const longMessages = [{ role: 'user', content: 'x'.repeat(300_000) }];
  const expectedClamped = clampMaxTokens({ messages: longMessages, tools: [], maxTokens: 65536 }, { contextWindow: 128000 })!;
  expect(expectedClamped).toBeLessThan(65536);
  const headroom = fixture({
    catalog: { ...model(), context_length: 128000 },
    infer: () => Response.json(result())
  });
  await headroom.source.complete({ ...request(), maxTokens: 65536 }, AbortSignal.timeout(1000));
  expect(JSON.parse(String(headroom.posts()[0]![1]!.body)).max_tokens).toBe(65536);
  await headroom.source.complete({ ...request(), messages: longMessages, maxTokens: 65536 }, AbortSignal.timeout(1000));
  expect(JSON.parse(String(headroom.posts()[1]![1]!.body)).max_tokens).toBe(expectedClamped);

  const narrowerProvider = fixture({
    catalog: { ...model(), context_length: 262144, top_provider: { context_length: 128000, max_completion_tokens: 65536 } },
    infer: () => Response.json(result())
  });
  await narrowerProvider.source.complete({ ...request(), messages: longMessages, maxTokens: 65536 }, AbortSignal.timeout(1000));
  expect(JSON.parse(String(narrowerProvider.posts()[0]![1]!.body)).max_tokens).toBe(expectedClamped);

  const overBudget = fixture({
    catalog: { ...model(), context_length: 128000, top_provider: { max_completion_tokens: 16384 } },
    infer: () => Response.json(result({ usage: { ...usage(), completion_tokens: 20000 } }))
  });
  await expect(overBudget.source.complete({ ...request(), maxTokens: 65536 }, AbortSignal.timeout(1000))).rejects.toMatchObject({
    code: 'refused', diagnostics: { failureReason: 'completion_usage' }
  });
});

it('names key verification when the Kilo profile response is malformed or oversized', async () => {
  const verify = (body: string) => verifyKiloGrant(
    { base_url: 'https://kilo.example', token: 'kilo-key' },
    { fetcher: (async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch }
  ).catch((error: unknown) => error);
  const malformed = await verify('{not json');
  expect(malformed).toMatchObject({ code: 'upstream', message: 'Kilo key verification failed' });
  const oversized = await verify(JSON.stringify({ success: true, padding: 'x'.repeat(600 * 1024) }));
  expect(oversized).toMatchObject({ code: 'upstream', message: 'Kilo key verification response exceeded the supported size' });
  for (const failure of [malformed, oversized]) expect((failure as Error).message).not.toContain('metadata');
});

it('keeps the catalog size error separate from the key-verification size error', async () => {
  const oversized = JSON.stringify({ data: [], padding: 'x'.repeat(4 * 1024 * 1024 + 1) });
  const respond = (async () => new Response(oversized, { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  await expect(verifyKiloCatalog({ fetcher: respond })).rejects.toMatchObject({ code: 'upstream', message: 'Kilo response exceeded the supported size' });
  await expect(verifyKiloGrant({ base_url: 'https://kilo.example', token: 'kilo-key' }, { fetcher: respond }))
    .rejects.toMatchObject({ code: 'upstream', message: 'Kilo key verification response exceeded the supported size' });
});
