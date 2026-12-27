import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createLocalApp } from './api.js';
import { observeAttemptDispatch } from './diagnostic-types.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { configure } from './source-factory.js';
import { configuredQuotaKey } from './provider-capacity-scope.js';
import { RoutingHistory, type CapacityScopeKey } from './routing-history.js';
import { noteCapacityDispatch, SourceError, Sources, type ModelRequest, type Source } from './source.js';

const scopeKey: CapacityScopeKey = `account:${'a'.repeat(64)}`;

it('counts only observed dispatches across independent stores without a diagnostics sink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-capacity-attempts-'));
  const histories: RoutingHistory[] = [], pools: Sources[] = [];
  const cancellationStarted = Promise.withResolvers<void>();
  const makeSource = (): Source => ({
    id: 'kilo', available: async () => true, sharedQuotaKey: async () => scopeKey,
    async complete(request, signal) {
      const step = request.messages[0]?.content;
      if (step === 'preflight') throw new SourceError('quota', 'Local pacing', undefined, undefined, { failureReason: 'local_pacing' });
      observeAttemptDispatch({ account: 'configured' });
      noteCapacityDispatch(scopeKey);
      if (step === 'quota') throw new SourceError('quota', 'Upstream rate limit', 1, undefined, { httpStatus: 429 });
      if (step === 'cancel') {
        cancellationStarted.resolve();
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      // Adapters can provide more than one dispatch observation for a source attempt.
      observeAttemptDispatch({ account: 'configured' });
      return step === 'known' ? { text: 'Measured reply', inputTokens: 9, outputTokens: 0 } : { text: 'Reply with no usage' };
    }
  });
  const request = (step: string): ModelRequest => ({ model: 'kilo', cwd: directory, stream: false, tools: [], messages: [{ role: 'user', content: step }] });
  const open = async () => {
    const history = await RoutingHistory.open(directory);
    histories.push(history);
    const pool = new Sources([makeSource()]);
    pools.push(pool);
    await pool.setRoutingHistory(history);
    return { pool, history };
  };
  try {
    const writer = await open(), reader = await open();
    const signal = new AbortController().signal;
    await writer.pool.complete(request('known'), signal);
    await reader.pool.complete(request('unknown'), signal);
    await expect(writer.pool.complete(request('preflight'), signal)).rejects.toMatchObject({ diagnostics: { failureReason: 'local_pacing' } });
    await expect(writer.pool.complete(request('quota'), signal)).rejects.toMatchObject({ code: 'quota' });
    const controller = new AbortController();
    const cancelled = writer.pool.complete(request('cancel'), controller.signal).catch(error => error);
    await cancellationStarted.promise;
    controller.abort();
    expect(await cancelled).toBe(controller.signal.reason);
    await writer.pool.flushRoutingHistory();

    const counts = { attempts: 4, passed: 2, failed: 1, cancelled: 1, rateLimited: 1,
      inputTokens: 9, outputTokens: 0, knownInput: 1, knownOutput: 1, unknownInput: 3, unknownOutput: 3 };
    const app = createLocalApp(reader.pool, { cwd: directory, port: 8788 });
    const status = await app.request('http://127.0.0.1:8788/v1/status');
    expect(status.status).toBe(200);
    const stored = await reader.history.capacitySnapshot([{ source: 'kilo', scopeKey }]);
    expect(stored.providers.get('kilo')).toEqual(counts);
    expect(stored.scopedUsage.get('kilo')?.get(scopeKey)).toEqual(counts);
    expect(stored.quota.size).toBe(0);
    const { sources } = await status.json();
    // The status cache may already contain the reader's previous request snapshot.
    await reader.pool.complete(request('unknown'), signal);
    expect(JSON.stringify(sources)).not.toContain(scopeKey);
    const row = reader.pool.status().sources.find(source => source.id === 'kilo');
    expect(row?.capacityUsage).toMatchObject(counts);
  } finally {
    try { await Promise.all(pools.map(pool => pool.close())); }
    finally {
      await Promise.all(histories.map(history => history.close()));
      await rm(directory, { recursive: true, force: true });
    }
  }
});

it('bounds coalesced scope reads without losing a verified hold or blocking caller cancellation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-capacity-scope-read-'));
  const history = await RoutingHistory.open(directory);
  const delayed = Promise.withResolvers<CapacityScopeKey>();
  const started = Promise.withResolvers<void>();
  let hung = false, reads = 0;
  const limited: Source = { id: 'kilo', available: async () => true,
    sharedQuotaKey: async () => {
      reads++;
      if (!hung) return scopeKey;
      started.resolve();
      return delayed.promise;
    },
    complete: async () => { throw new Error('The active quota should keep this route out of the draw.'); }
  };
  const healthy: Source = { id: 'zro', available: async () => true, complete: async () => ({ text: 'Healthy route answered' }) };
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: legacyKiloRegistry.adapters.filter(adapter => ['kilo', 'zro'].includes(adapter.id)) });
  const pool = new Sources([limited, healthy], { registry: () => registry });
  try {
    const observedAt = Date.now(), resetAt = observedAt + 60_000;
    await history.recordCapacityQuota('kilo', scopeKey, { observedAt, resetAt });
    await pool.setRoutingHistory(history);
    hung = true;
    const request: ModelRequest = { model: 'grunt', cwd: directory, stream: false, tools: [], messages: [{ role: 'user', content: 'Synthetic task' }] };
    const controller = new AbortController();
    const cancelled = pool.complete(request, controller.signal).catch(error => error);
    const normal = pool.complete(request, AbortSignal.timeout(1000));
    await started.promise;
    controller.abort();
    expect(await cancelled).toBe(controller.signal.reason);
    expect(await normal).toMatchObject({ text: 'Healthy route answered' });
    expect(reads).toBe(2);
    expect(pool.status().sources.find(row => row.id === 'kilo')).toMatchObject({ retryAt: resetAt });

    // Completion after timeout cannot replace the last admitted identity.
    delayed.resolve(`account:${'b'.repeat(64)}`);
    await new Promise(resolve => setImmediate(resolve));
    expect(pool.status().sources.find(row => row.id === 'kilo')).toMatchObject({ retryAt: resetAt });
  } finally {
    delayed.resolve(scopeKey);
    try { await pool.close(); }
    finally { await history.close(); await rm(directory, { recursive: true, force: true }); }
  }
});

it('ignores a legacy unscoped quota for a participating source and retains its separate outage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-capacity-legacy-quota-'));
  const history = await RoutingHistory.open(directory);
  let time = Date.now();
  const source: Source = { id: 'kilo', available: async () => true, sharedQuotaKey: async () => scopeKey,
    complete: async () => ({ text: 'Ready' }) };
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: legacyKiloRegistry.adapters.filter(adapter => adapter.id === 'kilo') });
  const pool = new Sources([source], { registry: () => registry, now: () => time });
  try {
    await history.failure('kilo', new SourceError('quota', 'Legacy unscoped quota'), 30, false, time);
    await history.failure('kilo', new SourceError('upstream', 'Existing outage'), 90, false, ++time);
    await pool.setRoutingHistory(history);
    expect(pool.status().sources[0]).toMatchObject({ errorCode: 'upstream', retryAt: time + 90_000 });
    const resetAt = time + 20_000;
    await history.recordCapacityQuota('kilo', scopeKey, { observedAt: time, resetAt }, time);
    time += 2500;
    await pool.refreshCapacityStatus();
    expect(pool.status().sources[0]).toMatchObject({ errorCode: 'upstream', retryAt: time + 87_500 });
  } finally {
    try { await pool.close(); }
    finally { await history.close(); await rm(directory, { recursive: true, force: true }); }
  }
});

it('skips an alias during fallback without a database and admits a rotated credential immediately', async () => {
  const ids = ['kilo', 'numes'];
  const shared = (id: string) => configuredQuotaKey(tmpdir(), id, 'https://example.com/v1/chat/completions',
    'fixture-model', changed === id ? 'rotated-fixture-key' : 'fixture-key', { GRUNT_SHARED_QUOTA_ALIASES: '1' })!;
  const calls: string[] = [];
  let time = Date.now(), changed: string | undefined;
  const retryAt = time + 30_000;
  const sources: Source[] = ids.map(id => ({
    id, available: async () => true,
    sharedQuotaKey: async () => shared(id),
    async complete() {
      calls.push(id);
      if (calls.length === 1) {
        const error = new SourceError('quota', 'Limited', 30, undefined, { httpStatus: 429 });
        error.sharedQuota = { key: shared(id), retryAt };
        throw error;
      }
      return { text: id };
    }
  }));
  const registry = admitListed({ ...legacyKiloRegistry,
    adapters: ids.map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!) });
  const pool = new Sources(sources, { registry: () => registry, now: () => time, random: () => 0.4 });
  const run = () => pool.complete({ model: 'grunt', cwd: tmpdir(), stream: false, tools: [],
    messages: [{ role: 'user', content: 'Synthetic turn.' }] }, AbortSignal.timeout(1000));
  try {
    await expect(run()).rejects.toThrow();
    expect(calls).toHaveLength(1);
    changed = ids.find(id => id !== calls[0]);
    time++;
    await expect(run()).resolves.toMatchObject({ text: changed });
    changed = undefined;
    time++;
    await expect(run()).rejects.toThrow();
    expect(calls).toHaveLength(2);
    time = retryAt;
    await expect(run()).resolves.toHaveProperty('text');
    expect(calls).toHaveLength(3);
  } finally { await pool.close(); }
});

it.each([
  ['reset', 2000, 1, 2],
  ['parked while asleep', 1500, 1, 1],
  ['explicit', 1500, 0, 1],
  ['budget expires', 1500, 1, 1],
  ['too far', 2001, 0, 1],
  ['budget', 1500, 0, 1],
  ['early wake', 1500, 1, 1],
  ['cancel', 1500, 1, 1],
  ['unsafe', 1500, 0, 1],
  ['native', 1500, 0, 1],
  ['disabled', 1500, 0, 1]
] as const)('paces an exhausted pool once at a known reset (%s)', async (mode, delay, waits, attempts) => {
  const ids = ['kilo', 'numes'];
  const shared = (id: string) => configuredQuotaKey(tmpdir(), id, 'https://example.com/v1/chat/completions',
    'fixture-model', 'fixture-key', { GRUNT_SHARED_QUOTA_ALIASES: '1' })!;
  const calls: string[] = [], sleeps: number[] = [];
  let time = Date.now();
  const controller = new AbortController();
  const retryAt = time + delay;
  const sources: Source[] = ids.map(id => ({
    id, available: async () => true, sharedQuotaKey: async () => shared(id),
    accountParked: () => mode === 'parked while asleep' && sleeps.length ? 'no_credit' : undefined,
    async complete(_request, _signal, _output, native) {
      calls.push(id);
      if (calls.length === 1) {
        if (mode === 'native') native?.();
        const error = new SourceError('quota', 'Limited', delay / 1000, undefined, { httpStatus: 429 });
        if (mode === 'unsafe') error.replay = 'unsafe';
        error.sharedQuota = { key: shared(id), retryAt };
        throw error;
      }
      return { text: id };
    }
  }));
  const registry = admitListed({ ...legacyKiloRegistry,
    adapters: ids.map(id => legacyKiloRegistry.adapters.find(adapter => adapter.id === id)!) });
  const quotaWait = async (ms: number, signal: AbortSignal) => {
    sleeps.push(ms);
    time += mode === 'early wake' ? ms - 1 : ms;
    if (mode === 'budget expires') time += 1000;
    if (mode === 'cancel') controller.abort();
    signal.throwIfAborted();
  };
  const pool = new Sources(sources, { registry: () => registry, now: () => time, random: () => 0.4,
    ...(mode === 'budget expires' ? { failedAttemptBudgetMs: 2000 } : {}),
    ...(mode === 'budget' ? { failedAttemptBudgetMs: 1000 } : {}),
    ...(mode === 'disabled' ? {} : { quotaWait }) });
  try {
    const turn = pool.complete({ model: mode === 'explicit' ? 'kilo' : 'grunt', cwd: tmpdir(), stream: false, tools: [],
      messages: [{ role: 'user', content: 'Synthetic turn.' }] }, controller.signal);
    if (mode === 'reset') {
      await expect(turn).resolves.toHaveProperty('text');
      expect(time).toBe(retryAt);
    } else if (mode === 'cancel') await expect(turn).rejects.toMatchObject({ name: 'AbortError' });
    else if (mode === 'budget expires') await expect(turn).rejects.toMatchObject({ code: 'timeout' });
    else if (mode === 'parked while asleep') await expect(turn).rejects.toBeInstanceOf(SourceError);
    else await expect(turn).rejects.toMatchObject({ code: 'quota' });
    expect(sleeps).toEqual(waits ? [delay] : []);
    expect(calls).toHaveLength(attempts);
    expect(new Set(calls).size).toBe(attempts);
  } finally { await pool.close(); }
});

it('enables reset waits only through the explicit opt-in', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-quota-wait-'));
  try {
    for (const flag of ['', '0', '1']) {
      const pool = configure({ GRUNT_SOURCES: 'kilo', GRUNT_CONFIG_DIR: directory,
        GRUNT_SHARED_QUOTA_ALIASES: '1', GRUNT_QUOTA_WAIT: flag });
      try { expect(pool.routingPolicy()).toBe(flag === '1' ? 'quota-wait-v1' : 'baseline'); }
      finally { await pool.close(); }
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
