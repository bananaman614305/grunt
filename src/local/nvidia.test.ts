import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { randomUUID } from 'node:crypto';
import { Sources } from './source.js';
import { clampMaxTokens } from './source-contract.js';
import { withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent, DiagnosticSink } from './diagnostic-types.js';
import { configure } from './source-factory.js';
import { Nvidia, NVIDIA_DEEPSEEK, readNvidiaGrant, writeNvidiaGrant } from './nvidia.js';
import { setup } from './setup.js';
import { signupPlanner } from './fixtures/signup-planner.js';
import { defaultProviderOrigin } from './vault.js';
import { setupFallbacks } from './fallback-setup.js';
import { bundledRegistry, validateRegistry } from '../registry.js';

const directories: string[] = [];
const grant = { base_url: 'https://grant.test/nvidia', token: 'synthetic-grant' };
const request = { model: 'nvidia', messages: [{ role: 'user', content: 'hello' }], tools: [], cwd: '/tmp', stream: false };
async function directory() { const path = await mkdtemp(join(tmpdir(), 'grunt-nvidia-')); directories.push(path); return path; }
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

it('pins NVIDIA capabilities and configures its dedicated source', async () => {
  const adapter = { id: 'nvidia', kind: 'model', tier: 'stable', weight: 0.2, modalities: ['text'], install: 'builtin:nvidia', model: NVIDIA_DEEPSEEK };
  expect(bundledRegistry.adapters.some(a => a.id === 'nvidia')).toBe(false);
  // The registry admits only the builtin text model with its pinned DeepSeek model.
  expect(validateRegistry({ ...bundledRegistry, adapters: [adapter] }).adapters).toEqual([
    expect.objectContaining({ id: 'nvidia', kind: 'model', modalities: ['text'], install: 'builtin:nvidia', model: NVIDIA_DEEPSEEK })
  ]);
  for (const change of [{ install: 'npm:untrusted' }, { install: 'builtin:other' }, { kind: 'agent' }, { modalities: ['image'] }]) {
    expect(() => validateRegistry({ ...bundledRegistry, adapters: [{ ...adapter, ...change }] })).toThrow();
  }
  const sources = configure({ GRUNT_SOURCES: 'nvidia' });
  expect(sources.sources).toHaveLength(1);
  expect(sources.sources[0]!.id).toBe('nvidia');
  expect(await sources.sources[0]!.available()).toBe(false);
  await sources.close();
});

it.each([undefined, 100000])('sends the exact DeepSeek model directly through the NVIDIA-scoped grant with budget %s', async maxTokens => {
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: NVIDIA_DEEPSEEK }] }) : Response.json({ model: NVIDIA_DEEPSEEK, choices: [{ message: { content: 'Hello from NVIDIA' } }], usage: { prompt_tokens: 4, completion_tokens: 8 } }));
  const source = new Nvidia({ loadGrant: async () => grant, fetcher });
  const response = await createLocalApp(new Sources([source])).request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, max_tokens: maxTokens, tools: [{ type: 'function', function: { name: 'read', parameters: {} } }] })
  });
  expect(response.status).toBe(200); expect(response.headers.get('x-grunt-source')).toBe('nvidia');
  expect((await response.json()).choices[0].message.content).toBe('Hello from NVIDIA');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0]![0]).toBe('https://grant.test/nvidia/v1/models');
  expect(fetcher.mock.calls[1]![0]).toBe('https://grant.test/nvidia/v1/chat/completions');
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body)).max_tokens).toBe(maxTokens);
  expect(JSON.parse(String(fetcher.mock.calls[1]![1]?.body))).toMatchObject({ model: NVIDIA_DEEPSEEK, tools: [{ function: { name: 'read' } }] });
});

it.each([[401, 'logged_out'], [402, 'quota'], [403, 'refused'], [429, 'quota'], [503, 'upstream']] as const)('stops after NVIDIA HTTP %s without contacting another backend', async (status, code) => {
  const fetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models') ? Response.json({ data: [{ id: NVIDIA_DEEPSEEK }] }) : new Response('secret upstream payload', { status, headers: { 'Retry-After': '27' } }));
  const source = new Nvidia({ loadGrant: async () => grant, fetcher });
  await expect(source.complete(request, AbortSignal.timeout(10_000))).rejects.toMatchObject({ code, message: `NVIDIA returned HTTP ${status}`, retryAfter: 27 });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[0]![0]).toBe('https://grant.test/nvidia/v1/models');
  expect(fetcher.mock.calls[1]![0]).toBe('https://grant.test/nvidia/v1/chat/completions');
});

it('stores only a private grant and rejects an unsafe grant file', async () => {
  const path = await directory();
  await writeNvidiaGrant(grant, path);
  expect(await readNvidiaGrant(path)).toEqual(grant);
  expect((await stat(join(path, 'nvidia.json'))).mode & 0o777).toBe(0o600);
  expect(await readdir(path)).toEqual(['nvidia.json']);
  await writeFile(join(path, 'nvidia.json'), JSON.stringify(grant) + ' '.repeat(1024 * 1024));
  await expect(readNvidiaGrant(path)).rejects.toThrow('Unsafe');
  await rm(join(path, 'nvidia.json'));
  await writeFile(join(path, 'nvidia.json'), JSON.stringify(grant), { mode: 0o644 });
  await expect(readNvidiaGrant(path)).rejects.toThrow('Unsafe');
  expect(await new Nvidia({ directory: path }).available()).toBe(false);
});

it.each(['http://grant.test', 'https://user:pass@grant.test', 'https://grant.test/?token=private'])('rejects unsafe grant endpoints (%s)', async base_url => {
  await expect(writeNvidiaGrant({ ...grant, base_url }, await directory())).rejects.toThrow('endpoint');
});

it('provisions NVIDIA without a local aggregator and reuses valid access', async () => {
  const path = await directory(); vi.stubEnv('GRUNT_CONFIG_DIR', path);
  const output: string[] = [];
  const squire = {
    credentials: { list: vi.fn(async () => [{ service: 'nvidia', reference: 'vault://nvidia', field_names: ['NVIDIA_API_KEY'] }]), grant: vi.fn(async () => grant) },
    runs: { start: vi.fn(), get: vi.fn() }
  };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: NVIDIA_DEEPSEEK }] })); vi.stubGlobal('fetch', fetcher);
  for (let i = 0; i < 2; i++) await setup(line => output.push(line), ['nvidia'], { squire });
  expect(squire.runs.start).not.toHaveBeenCalled(); expect(squire.credentials.grant).toHaveBeenCalledOnce();
  expect(await readNvidiaGrant(path)).toEqual(grant); expect(await readdir(path)).toEqual(['nvidia.json']);
  expect(JSON.stringify(output)).not.toContain('synthetic-grant');
  expect(output.some(line => line.startsWith('kilo:'))).toBe(false);
  expect(JSON.parse(await readFile(join(path, 'nvidia.json'), 'utf8'))).toEqual(grant);
});

it('requests free NVIDIA signup with Google reuse and host-scoped vault capture', async () => {
  const planner = await signupPlanner();
  try {
    await planner.squire.runs.start({ service: 'nvidia', plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none' });
    expect(planner.openSession).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://build.nvidia.com/settings/api-keys' }));
    const goal = String(planner.requests[0]?.messages[0]?.content);
    expect(goal).toContain('Prefer Google sign-in');
    expect(goal).toContain('Keep existing keys unchanged');
    expect(goal).not.toMatch(/free model|free inference endpoint/);
    expect(defaultProviderOrigin('nvidia')).toBe('https://integrate.api.nvidia.com');
  } finally { await planner.close(); }
});

it('continues other setup jobs when NVIDIA needs attention', async () => {
  const squire = { signup: vi.fn(), credentials: { list: vi.fn(), grant: vi.fn() }, runs: { start: vi.fn(), get: vi.fn() } };
  const verify = vi.fn(async () => {});
  const result = await setupFallbacks({ directory: await directory(), adapters: ['nvidia', 'opencode'], squire, run: async () => {}, verify, notify: () => {},
    setupProvider: async () => { throw new Error('verification needed'); } });
  expect(result).toEqual({ unavailable: ['nvidia'] }); expect(verify).toHaveBeenCalledOnce();
});

it('clamps outgoing max_tokens and attempt diagnostics when NVIDIA catalog lists token limits', async () => {
  const cappedFetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: NVIDIA_DEEPSEEK, context_length: 131072, max_output_tokens: 16384 }] })
    : Response.json({ model: NVIDIA_DEEPSEEK, choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 8 } }));
  const cappedSource = new Nvidia({ loadGrant: async () => grant, fetcher: cappedFetcher });
  const events: DiagnosticEvent[] = [];
  const sink: DiagnosticSink = { record: event => events.push(event), setQueuePosition: () => {}, setAttemptProgress: () => {} };
  try {
    await withDiagnosticContext({ requestId: randomUUID(), kind: 'user', attemptId: randomUUID(), sink }, () =>
      cappedSource.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(10_000)));
    expect(JSON.parse(String(cappedFetcher.mock.calls[1]![1]?.body)).max_tokens).toBe(16384);
    const dispatch = events.find(event => event.type === 'attempt.dispatch');
    expect(dispatch?.maxOutputTokens).toBe(16384);
  } finally {
    await cappedSource.close();
  }

  const headroomFetcher = vi.fn<typeof fetch>(async url => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: NVIDIA_DEEPSEEK, context_length: 131072 }] })
    : Response.json({ model: NVIDIA_DEEPSEEK, choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 4, completion_tokens: 8 } }));
  const source = new Nvidia({ loadGrant: async () => grant, fetcher: headroomFetcher });
  try {
    await source.complete({ ...request, maxTokens: 65536 }, AbortSignal.timeout(10_000));
    expect(JSON.parse(String(headroomFetcher.mock.calls[1]![1]?.body)).max_tokens).toBe(65536);

    const longMessages = [{ role: 'user', content: 'x'.repeat(300_000) }];
    const expectedClamped = clampMaxTokens({ messages: longMessages, tools: [], maxTokens: 65536 }, { contextWindow: 131072 })!;
    expect(expectedClamped).toBeLessThan(65536);
    await source.complete({ ...request, messages: longMessages, maxTokens: 65536 }, AbortSignal.timeout(10_000));
    expect(JSON.parse(String(headroomFetcher.mock.calls[2]![1]?.body)).max_tokens).toBe(expectedClamped);
  } finally {
    await source.close();
  }
});

it('keeps the catalog deadline through the NVIDIA reply', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  const fetcher = vi.fn<typeof fetch>(async url => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: NVIDIA_DEEPSEEK }] });
    deadline.abort();
    return Response.json({ choices: [{ message: { content: 'late' } }] });
  });
  const item = new Nvidia({ loadGrant: async () => grant, fetcher });
  try { await expect(item.complete(request, new AbortController().signal)).rejects.toMatchObject({ code: 'timeout' }); }
  finally { await item.close(); }
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('times out a slow NVIDIA catalog through the local completion API before inference', async () => {
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url).endsWith('/models')) {
      // The catalog never answers; only NVIDIA's own deadline can end the request.
      const signal = init!.signal!;
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    return Response.json({ model: NVIDIA_DEEPSEEK, choices: [{ message: { content: 'late' } }] });
  });
  const sources = new Sources([new Nvidia({ loadGrant: async () => grant, fetcher, timeout: 25 })]);
  try {
    const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request)
    });
    expect(response.status).toBe(504);
    expect(fetcher).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});
