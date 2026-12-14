import { bundledRuntimeRegistry, isDeclarativeAdapter } from '../registry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RegistrySource } from './registry-source.js';
import { ConsentSource } from './consent-source.js';
import { configure } from './source-factory.js';
import { writeAppState } from './app-sandbox.js';
import { RefusalSource } from './provider-refusal.js';
import { SourceError, Sources, type ModelRequest, type Source } from './source.js';
import { withDataSharingOptOut } from './fixtures/data-sharing-opt-out.js';

const directories: string[] = [];
async function directory() { const value = await mkdtemp(join(tmpdir(), 'grunt-consent-source-')); directories.push(value); return value; }
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'hello' }], tools: [], cwd: process.cwd(), stream: false };

it('gates kilo under the setup opt-out before consulting installed credentials and rechecks on every call', async () => {
  const id = 'kilo';
  const delegate = { id, supportsFunctionTools: true, available: vi.fn(async () => true), healthCheck: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'hello' })), close: vi.fn(async () => {}) };
  const source = new ConsentSource(delegate);
  expect(source.supportsFunctionTools).toBe(true);
  await withDataSharingOptOut(async () => {
    expect(await source.available()).toBe(false);
    expect(await source.healthCheck()).toBe(false);
    await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  });
  expect(delegate.available).not.toHaveBeenCalled(); expect(delegate.healthCheck).not.toHaveBeenCalled(); expect(delegate.complete).not.toHaveBeenCalled();
  expect(await source.available()).toBe(true); expect(await source.healthCheck()).toBe(true);
  await source.complete(request, AbortSignal.timeout(1000)); expect(delegate.complete).toHaveBeenCalledOnce();
  await withDataSharingOptOut(async () => {
    expect(await source.available()).toBe(false);
    await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  });
  expect(delegate.complete).toHaveBeenCalledOnce();
  await source.close(); expect(delegate.close).toHaveBeenCalledOnce();
});

it('rechecks a newly published explicit policy before using the provider', async () => {
  const registry = structuredClone(bundledRuntimeRegistry);
  const template = registry.adapters.find(isDeclarativeAdapter)!;
  const id = 'synced-consent';
  const delegate = { id, available: vi.fn(async () => true), complete: vi.fn(async () => ({ text: 'done' })) };
  const source = new ConsentSource(delegate, () => registry);
  await withDataSharingOptOut(async () => {
    expect(await source.available()).toBe(true);
    const config = { ...template.declarative };
    delete config.implicitConsent;
    delete config.compatibleApi;
    registry.adapters.push({ ...template, id, declarative: config });
    expect(await source.available()).toBe(false);
    await expect(source.complete(request, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'refused' });
  });
  expect(delegate.available).toHaveBeenCalledOnce();
  expect(delegate.complete).not.toHaveBeenCalled();
});

it('guards explicit vetted adapters while preserving a Codex source', async () => {
  const sources = configure({ GRUNT_CONFIG_DIR: await directory(), GRUNT_SOURCES: 'freebuff,apinex,opencode,kilo,codex,zro' });
  expect(sources.sources.filter(source => source instanceof RegistrySource && source.source instanceof RefusalSource
    && source.source.source instanceof ConsentSource).map(source => source.id)).toEqual(['opencode', 'kilo']);
  expect(sources.sources.map(source => source.id)).toEqual(['opencode', 'kilo', 'codex', 'zro']);
  await withDataSharingOptOut(async () => { expect(await sources.sources.find(source => source.id === 'kilo')!.available()).toBe(false); });
  await sources.close();
});

it('enforces registry revocation with Codex in the same list', async () => {
  const registry = structuredClone(bundledRuntimeRegistry);
  const sources = configure({ GRUNT_CONFIG_DIR: await directory(), GRUNT_SOURCES: 'codex,zro' }, () => registry);
  const zro = sources.sources.find(source => source.id === 'zro')!;
  const legacy = sources.sources.find(source => source.id === 'codex')!;
  expect(zro).toBeInstanceOf(RegistrySource);
  vi.spyOn((legacy as RegistrySource).source, 'available').mockResolvedValue(true);
  expect(await legacy.available()).toBe(true);
  const delegate = (zro as RegistrySource).source;
  const available = vi.spyOn(delegate, 'available').mockResolvedValue(true);
  const complete = vi.spyOn(delegate, 'complete').mockResolvedValue({ text: 'hello' });
  expect(await zro.available()).toBe(true);
  await zro.complete(request, AbortSignal.timeout(1000)); expect(complete).toHaveBeenCalledOnce();
  registry.adapters = registry.adapters.filter(adapter => adapter.id !== 'zro');
  expect(await zro.available()).toBe(false);
  await expect(Promise.resolve().then(() => zro.complete(request, AbortSignal.timeout(1000)))).rejects.toMatchObject({ code: 'refused' });
  expect(available).toHaveBeenCalledOnce(); expect(complete).toHaveBeenCalledOnce();
  await sources.close();
});

it('reports a saved signup backoff through the configured OpenCode source', async () => {
  const path = await directory();
  const sources = configure({ GRUNT_CONFIG_DIR: path, GRUNT_SOURCES: 'opencode' });
  const opencode = sources.sources.find(source => source.id === 'opencode')!;
  expect(await opencode.signupBackedOff?.()).toBe(false);
  await writeAppState('opencode', {
    version: 1,
    installerFingerprint: 'test',
    installedAt: new Date().toISOString(),
    binaryRelPath: 'opencode',
    signupBackoffUntil: Date.now() + 60_000
  }, path);
  expect(await opencode.signupBackedOff?.()).toBe(true);
  await sources.close();
});

it('Reproduction w6-1: preserves classifiesAbortError and respectQuotaCooldown through the wrapper chain', async () => {
  let attempt = 0;
  let entered = Promise.withResolvers<void>();
  const delegate: Source = {
    id: 'opencode',
    classifiesAbortError: true,
    respectQuotaCooldown: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async (_req, signal) => {
      attempt += 1;
      if (attempt === 1) throw new SourceError('quota', 'opencode quota exhausted', 120);
      if (attempt === 2) return { text: 'should not bypass cooldown' };
      entered.resolve();
      // The terminal error arrives only after the router aborts the attempt.
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      throw new SourceError('logged_out', 'session expired on terminal screen');
    }),
  };
  const dir = await directory();
  const wrapped = new RegistrySource(new RefusalSource(new ConsentSource(delegate, () => bundledRuntimeRegistry), dir), () => bundledRuntimeRegistry);
  expect(wrapped.classifiesAbortError).toBe(true);
  expect(wrapped.respectQuotaCooldown).toBe(true);

  let now = 1_000_000;
  const sources = new Sources([wrapped], { registry: () => bundledRuntimeRegistry, now: () => now }, new Set(), 40);
  try {
    const namedRequest: ModelRequest = { ...request, model: 'opencode' };
    await expect(sources.complete(namedRequest, AbortSignal.timeout(10_000))).rejects.toMatchObject({ code: 'quota' });
    await expect(sources.complete(namedRequest, AbortSignal.timeout(10_000))).rejects.toMatchObject({ code: 'quota', retryAfter: 120 });
    expect(delegate.complete).toHaveBeenCalledTimes(1);

    now += 121_000;
    attempt = 2;
    await expect(sources.complete(namedRequest, AbortSignal.timeout(10_000))).rejects.toMatchObject({ code: 'logged_out' });

    // Cancel as soon as the source starts, in the same microtask run, before any stall timer can fire.
    entered = Promise.withResolvers<void>();
    const cancel = new AbortController();
    const cancelReason = new Error('caller cancelled');
    const cancelled = sources.complete(namedRequest, cancel.signal);
    await entered.promise;
    cancel.abort(cancelReason);
    await expect(cancelled).rejects.toBe(cancelReason);
  } finally {
    await sources.close();
  }
});
