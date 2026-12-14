import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type * as FileSystem from 'node:fs/promises';
import { createLocalApp } from './api.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RefusalSource, ROUTING_REFUSAL_MS, accountParkedLocally, activeProviderRefusal, classifyRefusalResponse, clearProviderRefusal, clearRefusalById, readProviderRefusal, recordProviderRefusal } from './provider-refusal.js';
import { AccountBanError, PromptPolicyRefusal } from './provider-error.js';
import { SourceError, Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';

const fsHooks = vi.hoisted(() => ({ onUnlink: undefined as ((target: string) => void) | undefined }));
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof FileSystem>();
  return {
    ...actual,
    unlink: async (...args: Parameters<typeof actual.unlink>) => {
      const result = await actual.unlink(...args);
      fsHooks.onUnlink?.(String(args[0]));
      return result;
    }
  };
});

const directories: string[] = [];
afterEach(async () => {
  fsHooks.onUnlink = undefined;
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
const request: ModelRequest = { model: 'beatapi', messages: [{ role: 'user', content: 'hi' }], tools: [], cwd: '/tmp', stream: false };

it('keeps a confirmed account ban local and skips automatic, named and maintenance requests after a restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const inner: Source = {
    id: 'kilo', available: vi.fn(async () => true),
    complete: vi.fn(async () => { throw new AccountBanError({ httpStatus: 403 }); })
  };
  const registry = { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => adapter.id === 'kilo') };
  const original = new Sources([new RefusalSource(inner, directory)], { registry: () => registry });
  const feedback = vi.fn();
  original.setFeedback(feedback);
  try {
    await expect(original.complete({ ...request, model: 'kilo' }, AbortSignal.timeout(2000))).rejects.toThrow();
    expect(feedback).not.toHaveBeenCalled();
    expect(inner.complete).toHaveBeenCalledOnce();
    await expect(readProviderRefusal(directory, 'kilo')).resolves.toMatchObject({ account_banned: true, reason: 'account banned' });
    await recordProviderRefusal(directory, 'kilo', new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }), true);
  } finally { await original.close(); }
  const tomorrow = () => Date.now() + 24 * 60 * 60_000;
  const restored = new Sources([new RefusalSource(inner, directory, tomorrow)], { registry: () => registry, now: tomorrow });
  try {
    expect(restored.retired('kilo')).toBe(false);
    expect(restored.status().sources[0]).toMatchObject({ state: 'unavailable', routable: false, accountBanned: true, failureCause: 'banned' });
    await expect(restored.complete({ ...request, model: 'grunt' }, AbortSignal.timeout(2000))).rejects.toThrow();
    await expect(restored.complete({ ...request, model: 'kilo' }, AbortSignal.timeout(2000))).rejects.toBeInstanceOf(AccountBanError);
    const response = await createLocalApp(restored).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'kilo', messages: request.messages })
    });
    expect(response.status).toBe(403);
    expect(response.headers.get('Retry-After')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'refused', message: 'provider banned this account' } });
    await expect(restored.check('kilo', AbortSignal.timeout(2000))).resolves.toMatchObject({ outcome: 'deferred', code: 'refused' });
    expect(inner.complete).toHaveBeenCalledOnce();
  } finally { await restored.close(); }
});

it.each([
  new SourceError('quota', 'account banned', undefined, undefined, { httpStatus: 429 }),
  new PromptPolicyRefusal('prompt includes a banned term', { httpStatus: 403 }),
  new SourceError('upstream', 'account banned', undefined, undefined, { httpStatus: 503 })
])('leaves a rate limit, prompt refusal or upstream error unrecorded (%s)', async failure => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const source = new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => { throw failure; } }, directory);
  await expect(source.complete(request, AbortSignal.timeout(2000))).rejects.toBe(failure);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
});

it('requires a definite account signal in a rejected provider response', async () => {
  await expect(classifyRefusalResponse(Response.json({ error: { code: 'account_suspended' } }, { status: 403 }))).resolves.toBe('account_banned');
  await expect(classifyRefusalResponse(new Response('Your account has been banned', { status: 429 }))).resolves.toBeUndefined();
  await expect(classifyRefusalResponse(Response.json({ error: { code: 'content_policy_violation', message: 'The prompt contains a banned word' } }, { status: 403 }))).resolves.toBe('prompt_refused');
  await expect(classifyRefusalResponse(new Response('Forbidden', { status: 403 }))).resolves.toBeUndefined();
});

it('does not record a ban-shaped error from a cancelled request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const controller = new AbortController();
  const reason = new Error('request cancelled');
  const source = new RefusalSource({
    id: 'kilo', available: async () => true,
    complete: async () => {
      controller.abort(reason);
      throw new AccountBanError({ httpStatus: 403 });
    }
  }, directory);

  await expect(source.complete(request, controller.signal)).rejects.toBe(reason);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
  expect(source.accountParked()).toBeUndefined();
});

it('treats one provider refusal as a short routing bench, still sends a named request, and clears it on success', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  let now = Date.now();
  const inner: Source = { id: 'beatapi', available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'served' })) };
  const route = new RefusalSource(inner, directory, () => now);
  await recordProviderRefusal(directory, 'beatapi', new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }), true);
  expect(route.accountRefused()).toBe(true);
  // The refusal keeps automatic routing away briefly, but the wrapper itself never blocks a request. A request
  // that starts after the refusal clears it when it succeeds.
  await expect(route.complete(request, new AbortController().signal)).resolves.toEqual({ text: 'served' });
  expect(inner.complete).toHaveBeenCalledOnce();
  await expect(readProviderRefusal(directory, 'beatapi')).resolves.toBeUndefined();
  expect(route.accountRefused()).toBe(false);

  await recordProviderRefusal(directory, 'beatapi', new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }), true);
  expect(route.accountRefused()).toBe(true);
  now = Date.now() + ROUTING_REFUSAL_MS + 1000;
  expect(route.accountRefused()).toBe(false);
  // Setup still sees the record and starts no new signup until a success or the person clears it.
  await expect(readProviderRefusal(directory, 'beatapi')).resolves.toBeDefined();
});

it('keeps a refusal seen only by an availability read advisory: automatic routing still reaches the provider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const inner: Source = {
    id: 'kilo',
    available: vi.fn(async () => { throw new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }); }),
    complete: vi.fn(async () => ({ text: 'served' }))
  };
  const route = new RefusalSource(inner, directory);
  const sources = new Sources([route], { registry: () => ({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'kilo')!] }) });
  try {
    await expect(route.available()).rejects.toMatchObject({ code: 'refused' });
    expect(route.refusalRecorded()).toBe(true);
    expect(route.accountRefused()).toBe(false);
    expect(sources.retired('kilo')).toBe(false);
    expect(sources.needsSignup('kilo')).toBe(false);
    await expect(sources.complete({ ...request, model: 'grunt' }, new AbortController().signal)).resolves.toEqual({ text: 'served' });
    expect(inner.complete).toHaveBeenCalledOnce();
  } finally { await sources.close(); }
});

it('lets one automatic request test a route when a routed refusal expires, through the refusal wrapper', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  let offset = 0;
  const now = () => Date.now() + offset;
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const inner: Source = {
    id: 'kilo',
    available: vi.fn(async () => true),
    complete: vi.fn()
      .mockRejectedValueOnce(new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }))
      .mockImplementation(async () => { await held; return { text: 'served' }; })
  };
  const other: Source = { id: 'opencode', available: vi.fn(async () => false), complete: vi.fn(async () => ({ text: 'other' })) };
  const route = new RefusalSource(inner, directory, now);
  const registry = { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => ['kilo', 'opencode'].includes(adapter.id)) };
  const sources = new Sources([route, other], { registry: () => registry, now, random: () => 0 });
  const ask = (content: string) => sources.complete({ ...request, model: 'grunt', messages: [{ role: 'user', content }] }, AbortSignal.timeout(2000));
  try {
    await ask('refused').catch(() => {});
    expect(route.accountRefused()).toBe(true);
    offset += ROUTING_REFUSAL_MS + 1000;
    expect(route.accountRefused()).toBe(false);
    const first = ask('recovery');
    await vi.waitFor(() => expect(inner.complete).toHaveBeenCalledTimes(2));
    const others = await Promise.allSettled([1, 2, 3, 4].map(n => ask(`concurrent ${n}`)));
    expect(inner.complete).toHaveBeenCalledTimes(2);
    expect(others.every(result => result.status === 'rejected')).toBe(true);
    finish();
    await expect(first).resolves.toEqual({ text: 'served' });
    await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
  } finally { finish(); await sources.close(); }
});

it('does not let a reply to an older request remove a refusal recorded for a newer request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const inner: Source = {
    id: 'kilo',
    available: vi.fn(async () => true),
    complete: vi.fn()
      .mockImplementationOnce(async () => { await held; return { text: 'older reply' }; })
      .mockRejectedValueOnce(new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }))
      .mockResolvedValue({ text: 'served' })
  };
  const other: Source = { id: 'opencode', available: vi.fn(async () => false), complete: vi.fn(async () => ({ text: 'other' })) };
  const route = new RefusalSource(inner, directory);
  const registry = { ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(adapter => ['kilo', 'opencode'].includes(adapter.id)) };
  const sources = new Sources([route, other], { registry: () => registry, random: () => 0 });
  const ask = (content: string, model = 'grunt') => sources.complete({ ...request, model, messages: [{ role: 'user', content }] }, AbortSignal.timeout(2000));
  try {
    const older = ask('older', 'kilo');
    await vi.waitFor(() => expect(inner.complete).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 5));
    await expect(ask('newer', 'kilo')).rejects.toMatchObject({ code: 'refused' });
    expect(route.accountRefused()).toBe(true);
    release();
    await expect(older).resolves.toEqual({ text: 'older reply' });
    expect(route.accountRefused()).toBe(true);
    await expect(ask('automatic')).rejects.toBeDefined();
    expect(inner.complete).toHaveBeenCalledTimes(2);
  } finally { release(); await sources.close(); }
});

it('lets a clearance from a paused success clear only the refusal it saw, never one written after it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });
  const route = new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: '' }) }, directory);
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'older-refusal');
  // The old holder saw 'older-refusal' and pauses; another writer records a fresh refusal; the holder resumes.
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'fresh-refusal');
  await clearRefusalById(directory, 'kilo', 'older-refusal');
  expect(route.accountRefused()).toBe(true);
  expect((await readProviderRefusal(directory, 'kilo'))?.id).toBe('fresh-refusal');
  await clearRefusalById(directory, 'kilo', 'fresh-refusal');
  expect(route.accountRefused()).toBe(false);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
});

it('clears a refusal when a named request that started after it succeeds in the same clock tick', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  await recordProviderRefusal(directory, 'kilo', new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 }), true);
  const refusedAt = Date.parse((await readProviderRefusal(directory, 'kilo'))!.refused_at);
  // The wrapper's clock never moves past the refusal's own timestamp.
  const route = new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: 'served' }) }, directory, () => refusedAt);
  expect(route.accountRefused()).toBe(true);
  await expect(route.complete(request, new AbortController().signal)).resolves.toEqual({ text: 'served' });
  expect(route.accountRefused()).toBe(false);
});

it('keeps a completed clearance of a newer refusal when an older clearance is written last', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });
  const route = new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: '' }) }, directory);
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'older-refusal');
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'newer-refusal');
  await clearRefusalById(directory, 'kilo', 'newer-refusal');
  expect(route.accountRefused()).toBe(false);
  // The older request resumes and writes its clearance last.
  await clearRefusalById(directory, 'kilo', 'older-refusal');
  expect(route.accountRefused()).toBe(false);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
});

it('never removes a completed clearance when another writer records a refusal afterwards', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });
  const route = new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: '' }) }, directory);
  const marker = join(directory, 'refused-providers', 'kilo.json');
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'newer-refusal');
  const newer = await readFile(marker, 'utf8');
  await clearRefusalById(directory, 'kilo', 'newer-refusal');
  expect(route.accountRefused()).toBe(false);
  // A paused writer finishes afterwards: its record lands, then the newer record's write lands last again.
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'older-writer');
  await writeFile(marker, newer, { mode: 0o600 });
  expect(route.accountRefused()).toBe(false);
});

it.each([{ nested: true }, 42])('treats a marker with a malformed id (%j) as damaged: routing still answers over HTTP and signup stays blocked', async badId => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  await mkdir(join(directory, 'refused-providers'), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'refused-providers', 'kilo.json'),
    JSON.stringify({ id: badId, reason: 'HTTP 403', refused_at: new Date().toISOString(), routed: true }), { mode: 0o600 });
  const inner: Source = { id: 'kilo', available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'served' })) };
  const route = new RefusalSource(inner, directory);
  const sources = new Sources([route], { registry: () => ({ ...legacyKiloRegistry, adapters: [legacyKiloRegistry.adapters.find(adapter => adapter.id === 'kilo')!] }) });
  try {
    expect(route.accountRefused()).toBe(false);
    expect(route.refusalRecorded()).toBe(true);
    const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'grunt', messages: [{ role: 'user', content: 'hi' }] })
    });
    expect(response.status).toBe(200);
    expect(inner.complete).toHaveBeenCalledOnce();
    await expect(readProviderRefusal(directory, 'kilo')).resolves.toMatchObject({ reason: 'unreadable refusal record' });
  } finally { await sources.close(); }
});

it('still clears a legacy refusal record that has no id', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  await mkdir(join(directory, 'refused-providers'), { recursive: true, mode: 0o700 });
  const refusedAt = Date.now() - 1000;
  await writeFile(join(directory, 'refused-providers', 'kilo.json'),
    JSON.stringify({ reason: 'HTTP 403', refused_at: new Date(refusedAt).toISOString(), routed: true }), { mode: 0o600 });
  const route = new RefusalSource({ id: 'kilo', available: async () => true, complete: async () => ({ text: 'served' }) }, directory);
  expect(route.accountRefused()).toBe(true);
  await expect(route.complete(request, new AbortController().signal)).resolves.toEqual({ text: 'served' });
  expect(route.accountRefused()).toBe(false);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
});

it('rejects world-readable clearance spoofing and removes active clearance files on clearProviderRefusal', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'spoof-test');
  const clearedFile = join(
    directory,
    'refused-providers',
    'kilo.cleared',
    createHash('sha256').update('spoof-test').digest('hex')
  );
  await mkdir(join(directory, 'refused-providers', 'kilo.cleared'), { recursive: true, mode: 0o700 });
  await writeFile(clearedFile, '', { mode: 0o644 });
  if (process.platform !== 'win32') {
    await chmod(clearedFile, 0o644);
    expect((await readProviderRefusal(directory, 'kilo'))?.id).toBe('spoof-test');
  }
  await chmod(clearedFile, 0o600);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
  expect(await clearProviderRefusal(directory, 'kilo')).toBe(true);
  await expect(readFile(clearedFile)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('removes all older clearance files on force clear, clears partially damaged parked records, and serializes same-provider record and clear', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-refusal-')); directories.push(directory);
  const refusal = () => new SourceError('refused', 'forbidden', undefined, undefined, { httpStatus: 403 });

  // Older clearance for 'reused-id' must not survive a force clear after a newer refusal overwrote the marker.
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'reused-id');
  await clearRefusalById(directory, 'kilo', 'reused-id');
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'later-id');
  expect(await clearProviderRefusal(directory, 'kilo')).toBe(true);
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'reused-id');
  expect((await readProviderRefusal(directory, 'kilo'))?.id).toBe('reused-id');
  expect(await clearProviderRefusal(directory, 'kilo')).toBe(true);

  // A partially damaged record (missing `reason`) that routing treats as parked must also clear with parkedOnly=true.
  await mkdir(join(directory, 'refused-providers'), { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, 'refused-providers', 'kilo.json'),
    JSON.stringify({ id: 'partial-ban', account_banned: true, refused_at: new Date().toISOString() }),
    { mode: 0o600 }
  );
  expect(accountParkedLocally(directory, 'kilo')).toBe('banned');
  expect(await clearProviderRefusal(directory, 'kilo', true)).toBe(true);
  expect(accountParkedLocally(directory, 'kilo')).toBeUndefined();
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();

  // Concurrent record and clear against the same provider serialize on the shared marker lock.
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'initial');
  await Promise.all([
    clearProviderRefusal(directory, 'kilo'),
    recordProviderRefusal(directory, 'kilo', refusal(), true, 'concurrent')
  ]);
  const final = await readProviderRefusal(directory, 'kilo');
  if (final !== undefined) {
    expect(final.id).toBe('concurrent');
  }
  await clearProviderRefusal(directory, 'kilo');

  // Force-clearing an already-cleared marker unlinks the marker before removing clearance files so readers never see reactivation.
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'cleared-first');
  await clearRefusalById(directory, 'kilo', 'cleared-first');
  expect(activeProviderRefusal(directory, 'kilo')).toBeUndefined();
  const observedOnClearanceUnlink: Array<unknown> = [];
  fsHooks.onUnlink = target => {
    if (target.includes('kilo.cleared')) {
      observedOnClearanceUnlink.push(activeProviderRefusal(directory, 'kilo'));
    }
  };
  expect(await clearProviderRefusal(directory, 'kilo')).toBe(true);
  fsHooks.onUnlink = undefined;
  expect(observedOnClearanceUnlink).toEqual([undefined]);

  // Malformed clearance entries (regular file or symlink) are cleaned up without blocking marker removal or following symlinks.
  const clearedEntry = join(directory, 'refused-providers', 'kilo.cleared');
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'file-clearance');
  await writeFile(clearedEntry, 'not-a-directory', { mode: 0o600 });
  expect(await clearProviderRefusal(directory, 'kilo')).toBe(true);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
  await expect(lstat(clearedEntry)).rejects.toMatchObject({ code: 'ENOENT' });

  const externalTarget = await mkdtemp(join(tmpdir(), 'grunt-refusal-external-')); directories.push(externalTarget);
  const sentinel = join(externalTarget, 'keep.txt');
  await writeFile(sentinel, 'untouched', { mode: 0o600 });
  await recordProviderRefusal(directory, 'kilo', refusal(), true, 'symlink-clearance');
  await symlink(externalTarget, clearedEntry);
  expect(await clearProviderRefusal(directory, 'kilo')).toBe(true);
  await expect(readProviderRefusal(directory, 'kilo')).resolves.toBeUndefined();
  await expect(lstat(clearedEntry)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(sentinel, 'utf8')).toBe('untouched');
});
