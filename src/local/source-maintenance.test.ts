import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { ConsentSource } from './consent-source.js';
import { observeAvailabilityFailure } from './provider-error.js';
import { Sources, SourceError } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const directories: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const fake = (id = 'kilo'): Source => ({ id, available: vi.fn(async () => true), healthCheck: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'hello' })) });
const request = (model: string): ModelRequest => ({ model, messages: [{ role: 'user', content: `A real user request for ${model}` }], tools: [], cwd: tmpdir(), stream: false });
const signal = () => new AbortController().signal;

it('performs exactly one bounded source reply in a private empty directory and cleans it up', async () => {
  const source = fake(), sources = new Sources([source], { registry: () => legacyKiloRegistry });
  let scratch = '';
  vi.mocked(source.complete).mockImplementation(async (request, caller) => {
    scratch = request.cwd;
    expect(request).toMatchObject({ model: 'kilo', tools: [], stream: false, maxTokens: 1024 });
    expect(request.messages).toEqual([{ role: 'user', content: 'Say hello in one short sentence.' }]);
    expect((await stat(scratch)).mode & 0o777).toBe(0o700);
    expect(await readdir(scratch)).toEqual([]);
    expect(caller.aborted).toBe(false);
    return { text: 'hello' };
  });
  expect(await sources.check('kilo', signal())).toMatchObject({ outcome: 'passed', evidence: 'reply' });
  expect(source.complete).toHaveBeenCalledOnce(); expect(source.available).not.toHaveBeenCalled(); expect(source.healthCheck).not.toHaveBeenCalled();
  await expect(stat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready', active: 0 });
  expect(sources.sources[0]).toBe(source);
});

it('does not substitute another healthy provider when a maintenance route is limited', async () => {
  const limited = fake(), other = fake('opencode');
  vi.mocked(limited.complete).mockRejectedValue(new SourceError('quota', 'Synthetic private upstream body', 120, 'Synthetic private output'));
  const sources = new Sources([limited, other], { registry: () => legacyKiloRegistry });
  const result = await sources.check('kilo', signal());
  expect(result).toMatchObject({ outcome: 'failed', code: 'quota' });
  expect(result.retryAt).toBeGreaterThan(Date.now());
  expect(other.complete).not.toHaveBeenCalled();
  expect(sources.status().sources[0]).toMatchObject({ state: 'limited', errorCode: 'quota' });
  expect(JSON.stringify(sources.status())).not.toContain('Synthetic private');
  expect(await sources.check('kilo', signal())).toMatchObject({ outcome: 'deferred', code: 'quota' });
  expect(limited.complete).toHaveBeenCalledOnce();
});

it.each([120, undefined])('shows a maintenance quota in status without benching the route (Retry-After: %s)', async retryAfter => {
  const now = 1000;
  const limited = fake('zro'), fallback = fake('livekit');
  vi.mocked(limited.complete).mockRejectedValueOnce(new SourceError('quota', 'Synthetic quota', retryAfter));
  vi.mocked(fallback.complete).mockResolvedValue({ text: 'fallback' });
  const sources = new Sources([limited, fallback], { registry: () => legacyKiloRegistry, now: () => now, random: () => 0 });
  const retryAt = retryAfter === undefined ? undefined : now + retryAfter * 1000;
  expect(await sources.check('zro', signal())).toEqual({ outcome: 'failed', code: 'quota', ...(retryAt === undefined ? {} : { retryAt }) });
  expect(sources.status().sources[0]).toMatchObject({ state: 'limited', errorCode: 'quota' });
  // Only a real request can bench a route: the next one still reaches it.
  expect(sources.dispatchEligible('zro')).toBe(true);
  expect(await sources.complete(request('grunt'), signal())).toEqual({ text: 'hello' });
  expect(limited.complete).toHaveBeenCalledTimes(2);
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready' });
});

it('lets the next real request reach a route whose maintenance check hit a quota', async () => {
  const limited = fake('zro');
  vi.mocked(limited.complete).mockRejectedValueOnce(new SourceError('quota', 'Synthetic quota', 120));
  const sources = new Sources([limited], { registry: () => legacyKiloRegistry, now: () => 1000 });
  await sources.check('zro', signal());
  await expect(sources.complete(request('grunt'), signal())).resolves.toEqual({ text: 'hello' });
  expect(limited.complete).toHaveBeenCalledTimes(2);
});

it('does not bench a source when maintenance observes quota during a pending availability check', async () => {
  const limited = fake('zro'), fallback = fake('livekit');
  let finishAvailability!: (available: boolean) => void;
  let finishFallback!: (available: boolean) => void;
  vi.mocked(limited.available).mockImplementationOnce(() => new Promise(resolve => { finishAvailability = resolve; }));
  vi.mocked(fallback.available).mockImplementationOnce(() => new Promise(resolve => { finishFallback = resolve; }));
  vi.mocked(limited.complete).mockRejectedValueOnce(new SourceError('quota', 'Synthetic quota', 120));
  vi.mocked(fallback.complete).mockResolvedValue({ text: 'fallback' });
  const sources = new Sources([limited, fallback], { registry: () => legacyKiloRegistry, now: () => 1000, random: () => 0 });
  const pending = sources.complete(request('grunt'), signal());
  await vi.waitFor(() => expect(limited.available).toHaveBeenCalledOnce());
  try {
    expect(await sources.check('zro', signal())).toMatchObject({ outcome: 'failed', code: 'quota', retryAt: 121000 });
  } finally {
    finishAvailability(true);
    finishFallback(true);
  }
  expect(await pending).toEqual({ text: 'hello' });
  expect(limited.complete).toHaveBeenCalledTimes(2);
});

it('counts a recent real user reply without generating more inference, even if another source is busy', async () => {
  let now = 100000000;
  const source = fake(), other = fake('opencode'), sources = new Sources([source, other], { registry: () => legacyKiloRegistry, now: () => now });
  await sources.complete(request('kilo'), signal());
  now += 1000;
  let finish!: (reply: Completion) => void;
  vi.mocked(other.complete).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const busy = sources.complete(request('opencode'), signal());
  await vi.waitFor(() => expect(other.complete).toHaveBeenCalledOnce());
  try {
    expect(await sources.check('kilo', signal())).toEqual({ outcome: 'passed', evidence: 'reply', lastSuccessAt: now - 1000 });
    expect(source.complete).toHaveBeenCalledOnce();
  } finally { finish({ text: 'other completed' }); await busy; }
});

it('defers a fresh check while any coding request is active', async () => {
  const source = fake(), other = fake('opencode'), sources = new Sources([source, other]);
  let finish!: (reply: Completion) => void;
  vi.mocked(other.complete).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const busy = sources.complete(request('opencode'), signal());
  try {
    expect(await sources.check('kilo', signal())).toEqual({ outcome: 'deferred', code: 'busy' });
    expect(source.complete).not.toHaveBeenCalled();
  } finally { finish({ text: 'other completed' }); await busy; }
});

it.each(['pending', 'verifying'] as const)('defers foreground %s without touching a source', async state => {
  const source = fake(), sources = new Sources([source]); sources[state].add('kilo');
  expect(await sources.check('kilo', signal())).toEqual({ outcome: 'deferred', code: 'foreground' });
  expect(source.complete).not.toHaveBeenCalled(); expect(source.available).not.toHaveBeenCalled();
});

it('never probes retired, missing or registry-removed sources', async () => {
  const source = fake(), retired = fake('apinex');
  const sources = new Sources([source, retired], { registry: () => ({ ...legacyKiloRegistry, adapters: [] }) }, new Set(['apinex']));
  for (const id of ['apinex', 'kilo', 'missing']) expect(await sources.check(id, signal())).toEqual({ outcome: 'deferred', code: 'not_installed' });
  expect(source.complete).not.toHaveBeenCalled(); expect(retired.complete).not.toHaveBeenCalled();
});

it.each(['removed', 'foreground'] as const)('rechecks %s eligibility after asynchronous scratch-directory creation', async change => {
  const source = fake();
  let registry = structuredClone(legacyKiloRegistry);
  const sources = new Sources([source], { registry: () => registry });
  const checked = sources.check('kilo', signal());
  // This runs while check() is awaiting its first filesystem operation.
  if (change === 'removed') registry = { ...registry, adapters: [] };
  else sources.pending.add('kilo');
  expect(await checked).toEqual({ outcome: 'deferred', code: change === 'removed' ? 'not_installed' : 'foreground' });
  expect(source.complete).not.toHaveBeenCalled();
});

it('honors the setup opt-out through the same source wrapper without signup or fallback', async () => {
  await withDataSharingOptOut(async () => {
    const source = fake(), sources = new Sources([new ConsentSource(source)]);
    expect(await sources.check('kilo', signal())).toEqual({ outcome: 'failed', code: 'refused' });
    expect(source.complete).not.toHaveBeenCalled();
  });
});

it('does not reuse a success older than one day or a success superseded by a failure', async () => {
  let now = 100000000;
  const source = fake(), sources = new Sources([source], { registry: () => legacyKiloRegistry, now: () => now });
  await sources.complete(request('kilo'), signal());
  now += 86400001;
  expect(await sources.check('kilo', signal())).toMatchObject({ outcome: 'passed', evidence: 'reply' });
  expect(source.complete).toHaveBeenCalledTimes(2);
  vi.mocked(source.complete).mockRejectedValueOnce(new SourceError('upstream', 'Synthetic failure'));
  await expect(sources.complete(request('kilo'), signal())).rejects.toThrow('Synthetic failure');
  expect(await sources.check('kilo', signal())).toMatchObject({ outcome: 'deferred' });
  expect(source.complete).toHaveBeenCalledTimes(3);
});

it('rejects empty replies and removes the scratch directory after failure', async () => {
  const source = fake(), sources = new Sources([source]); let scratch = '';
  vi.mocked(source.complete).mockImplementation(async request => { scratch = request.cwd; return { text: '  ' }; });
  expect(await sources.check('kilo', signal())).toEqual({ outcome: 'failed', code: 'upstream' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'error' });
  await expect(stat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('awaits native cleanup after caller cancellation before releasing the maintenance check', async () => {
  const source = fake(), sources = new Sources([source]), controller = new AbortController();
  let scratch = '', finish!: () => void;
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  vi.mocked(source.complete).mockImplementation(async (request, caller) => {
    scratch = request.cwd;
    await new Promise<void>(resolve => caller.addEventListener('abort', () => resolve(), { once: true }));
    await cleanup;
    throw caller.reason;
  });
  let settled = false;
  const checked = sources.check('kilo', controller.signal).finally(() => { settled = true; });
  await vi.waitFor(() => expect(source.complete).toHaveBeenCalledOnce());
  controller.abort(new Error('Synthetic cancellation'));
  await setImmediate(); expect(settled).toBe(false); expect((await stat(scratch)).isDirectory()).toBe(true);
  finish(); await expect(checked).rejects.toThrow('Synthetic cancellation');
  await expect(stat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'unknown', active: 0 });
});

it('does not let a caller mutate maintenance metadata through a cached snapshot', () => {
  const source = fake(), sources = new Sources([source]);
  const entry = { nextCheckAt: 12345, outcome: 'passed' as const, evidence: 'reply' as const };
  sources.setMaintenance(() => ({ kilo: entry }));
  sources.status().sources[0]!.maintenance!.nextCheckAt = 99;
  expect(sources.status().sources[0]!.maintenance!.nextCheckAt).toBe(12345);
});

it('does not let an earlier accepted maintenance reply clear a newer user quota cooldown', async () => {
  const source = fake(), sources = new Sources([source], { registry: () => legacyKiloRegistry });
  let finish!: (reply: Completion) => void;
  vi.mocked(source.complete).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockRejectedValueOnce(new SourceError('quota', 'Synthetic newer quota failure', 120));
  const checked = sources.check('kilo', signal());
  await vi.waitFor(() => expect(source.complete).toHaveBeenCalledOnce());
  await expect(sources.complete(request('kilo'), signal())).rejects.toThrow('Synthetic newer quota failure');
  finish({ text: 'Earlier accepted reply' });
  expect(await checked).toMatchObject({ outcome: 'deferred', code: 'quota' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'limited', errorCode: 'quota' });
  await expect(sources.complete({ ...request('grunt'), messages: [{ role: 'user', content: 'Next task must honor cooldown' }] }, signal())).rejects.toMatchObject({ code: 'quota' });
  expect(source.complete).toHaveBeenCalledTimes(2);
});

it('does not let an older maintenance failure erase a newer actual user success', async () => {
  const source = fake(), sources = new Sources([source], { registry: () => legacyKiloRegistry });
  let reject!: (error: unknown) => void;
  vi.mocked(source.complete).mockImplementationOnce(() => new Promise((_resolve, failed) => { reject = failed; }));
  const checked = sources.check('kilo', signal());
  await vi.waitFor(() => expect(source.complete).toHaveBeenCalledOnce());
  await sources.complete(request('kilo'), signal());
  reject(new SourceError('upstream', 'Older maintenance request failed'));
  expect(await checked).toMatchObject({ outcome: 'passed', evidence: 'reply' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'ready', active: 0 });
});

it('does not let a late maintenance success erase a newer failed availability observation', async () => {
  const source = fake(), sources = new Sources([source]);
  let finish!: (reply: Completion) => void;
  vi.mocked(source.complete).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const checked = sources.check('kilo', signal());
  await vi.waitFor(() => expect(source.complete).toHaveBeenCalledOnce());
  vi.mocked(source.available).mockResolvedValue(false);
  await sources.models();
  finish({ text: 'Earlier accepted reply' });
  expect(await checked).toEqual({ outcome: 'deferred', code: 'busy' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'unavailable', active: 0 });
});

it('checks Free-Pi metadata without issuing inference calls', async () => {
  const now = Date.now();
  const source = { ...fake('freepi'), metadataOnlyMaintenance: true, supportsFunctionTools: true };
  const sources = new Sources([source], { registry: () => legacyKiloRegistry, now: () => now });
  try {
    expect(await sources.check('freepi', signal())).toMatchObject({ outcome: 'passed', evidence: 'metadata' });
    expect(source.healthCheck).toHaveBeenCalledOnce();
    expect(source.complete).not.toHaveBeenCalled();
  } finally { await sources.close(); }
});

it('uses a recent user reply from a wrapped metadata-only route during local pacing', async () => {
  const lastSuccessAt = 100_000_000;
  const retryAt = lastSuccessAt + 60_000;
  let now = lastSuccessAt;
  const source = {
    ...fake('beatapi'), metadataOnlyMaintenance: true,
    localLimit: () => now > lastSuccessAt && now < retryAt ? { reason: 'local_pacing' as const, retryAt } : undefined
  };
  vi.mocked(source.healthCheck).mockImplementation(async () => !source.localLimit());
  const sources = new Sources([new ConsentSource(source)], { registry: () => legacyKiloRegistry, now: () => now });
  const app = createLocalApp(sources);
  try {
    const reply = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request('beatapi'))
    });
    expect(reply.status).toBe(200);
    now += 25_000;
    expect(sources.status().sources[0]).toMatchObject({ state: 'limited', lastSuccessAt, retryAt });
    expect.soft(await sources.check('beatapi', signal())).toEqual({ outcome: 'passed', evidence: 'reply', lastSuccessAt });
    const observe = await app.request('http://127.0.0.1:8788/v1/observe?limit=0');
    const { routes } = await observe.json();
    expect.soft(routes[0]).toMatchObject({ id: 'beatapi', state: 'limited', retryAt });
    expect.soft(routes[0]).not.toHaveProperty('errorCode');
    expect.soft(source.healthCheck).not.toHaveBeenCalled();
    expect(source.complete).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});

it.each([
  { reason: 'local_pacing', retryAt: 61_000, code: 'quota' },
  { reason: 'local_busy', retryAt: undefined, code: 'busy' },
  { reason: 'local_busy', retryAt: 1_000, code: 'busy' }
] as const)('defers a metadata-only route without a reply while it is $reason (deadline: $retryAt)', async ({ reason, retryAt, code }) => {
  const now = 1_000;
  const source = { ...fake('beatapi'), metadataOnlyMaintenance: true, localLimit: () => ({ reason, ...(retryAt === undefined ? {} : { retryAt }) }) };
  vi.mocked(source.healthCheck).mockResolvedValue(false);
  const sources = new Sources([source], { registry: () => legacyKiloRegistry, now: () => now });
  expect(await sources.check(source.id, signal())).toEqual({ outcome: 'deferred', code, ...(retryAt !== undefined && retryAt > now ? { retryAt } : {}) });
  expect(source.healthCheck).not.toHaveBeenCalled();
  expect(sources.status().sources[0]).not.toHaveProperty('errorCode');
});

it.each([
  { reason: 'local_pacing', retryAfter: 35, code: 'quota', retryAt: 36_000 },
  { reason: 'local_busy', retryAfter: undefined, code: 'busy', retryAt: undefined }
] as const)('defers when metadata availability races with $reason', async ({ reason, retryAfter, code, retryAt }) => {
  const source: Source = {
    id: 'beatapi', metadataOnlyMaintenance: true, complete: vi.fn(),
    available: vi.fn(async () => {
      observeAvailabilityFailure(new SourceError('quota', 'Synthetic local limit', retryAfter, undefined, { failureReason: reason }));
      return false;
    })
  };
  const sources = new Sources([source], { registry: () => legacyKiloRegistry, now: () => 1_000 });
  expect(await sources.check(source.id, signal())).toEqual({ outcome: 'deferred', code, ...(retryAt === undefined ? {} : { retryAt }) });
  expect(source.available).toHaveBeenCalledOnce();
  expect(sources.status().sources[0]).toMatchObject({ state: 'unknown' });
  expect(sources.status().sources[0]).not.toHaveProperty('errorCode');
});

it('preserves an authentication failure reported by a metadata-only health check', async () => {
  const source = { ...fake('beatapi'), metadataOnlyMaintenance: true };
  vi.mocked(source.healthCheck).mockImplementation(async () => {
    observeAvailabilityFailure(new SourceError('logged_out', 'Synthetic expired login', undefined, undefined, { httpStatus: 401 }));
    return false;
  });
  const sources = new Sources([source], { registry: () => legacyKiloRegistry });
  expect(await sources.check(source.id, signal())).toEqual({ outcome: 'failed', code: 'logged_out' });
  expect(sources.status().sources[0]).toMatchObject({ state: 'unavailable', errorCode: 'logged_out', failureCause: 'auth_invalid', httpStatus: 401 });
});

it('rejects late replies arriving after the provider watchdog fires and preserves explicit cancellation on PTY sources', async () => {
  const lateReplySource: Source = {
    id: 'freebuff-cli',
    classifiesAbortError: true,
    complete: vi.fn(async (_req, runSignal) => {
      await new Promise<void>(resolve => runSignal.addEventListener('abort', () => resolve(), { once: true }));
      await new Promise(resolve => setTimeout(resolve, 25));
      return { text: 'late reply after watchdog' };
    })
  };
  const sources = new Sources([lateReplySource], undefined, new Set(), 80);
  try {
    expect(await sources.check(lateReplySource.id, new AbortController().signal)).toEqual({ outcome: 'failed', code: 'timeout' });
  } finally {
    await sources.close();
  }

  const lateQuotaSource: Source = {
    id: 'freebuff-cli',
    classifiesAbortError: true,
    complete: vi.fn(async (_req, runSignal) => {
      await new Promise<void>(resolve => runSignal.addEventListener('abort', () => resolve(), { once: true }));
      await new Promise(resolve => setTimeout(resolve, 25));
      throw new SourceError('quota', 'late quota error');
    })
  };
  const cancel = new AbortController();
  const cancelReason = new Error('explicit maintenance cancel');
  const cancelSources = new Sources([lateQuotaSource]);
  try {
    setTimeout(() => cancel.abort(cancelReason), 20);
    await expect(cancelSources.check(lateQuotaSource.id, cancel.signal)).rejects.toBe(cancelReason);
  } finally {
    await cancelSources.close();
  }
});
