import { DeclarativeApi } from './declarative-api.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Sources, SourceError, emitStreamReasoning, emitStreamText } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { PROVIDER_TIMING, abortable, providerLiveness } from './provider-liveness.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { readOpenAiStream } from './openai-stream.js';
import { ATTEMPT_ACCEPTANCE_MS, MAX_FAILED_ATTEMPT_BUDGET_MS, RECOVERY_TOOL_PRE_COMMIT_STALL_MS, TOOL_PRE_COMMIT_STALL_MS } from './routing.js';
import { createLocalApp } from './api.js';
import { openAcpClient } from './acp-client.js';
import { DiagnosticsStore } from './diagnostics.js';
import { admitListed } from './fixtures/admitted-models.js';

const opencode = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
const registry = { ...legacyKiloRegistry, adapters: [{ ...opencode, id: 'kilo', install: 'builtin:kilo', weight: 0.5 }, { ...opencode, weight: 0.5 }] };
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Finish the task' }], cwd: '/tmp', tools: [], stream: false };
const chain = (sources: Source[], sticky: boolean, deadline: number) =>
  new Sources(sources, sticky ? { registry: () => registry, random: () => 0 } : undefined, new Set(), deadline);
const next = () => ({ id: 'opencode', available: async () => true, complete: vi.fn(async () => ({ text: 'next answer' })) });
let log: ReturnType<typeof vi.spyOn>;
afterEach(() => { log?.mockRestore(); vi.unstubAllEnvs(); vi.useRealTimers(); });

// Runs work on a fake clock that advances only when timers are due, so millisecond deadlines and
// budgets below measure logical time and machine load cannot reorder them.
const realSetImmediate = globalThis.setImmediate;
async function onFakeClock<T>(work: () => Promise<T>): Promise<{ result: T; elapsedMs: number; finishedAt: number }> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  try {
    const started = Date.now();
    let settled = false;
    const running = work().finally(() => { settled = true; });
    // Routing yields real setImmediate turns between metadata reads; let them run before the clock moves.
    while (!settled) { await new Promise(resolve => realSetImmediate(resolve)); await vi.advanceTimersByTimeAsync(1); }
    return { result: await running, elapsedMs: Date.now() - started, finishedAt: Date.now() };
  } finally { vi.useRealTimers(); }
}

it.each([false, true])('an unaccepted source falls through to the next source at the deadline (sticky=%s)', async sticky => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  let seen: AbortSignal | undefined;
  const failed = vi.fn();
  const hang: Source = { id: 'kilo', reportsOutput: true, available: async () => true, failed,
    complete: (_request, signal) => {
      providerLiveness()?.awaitAcceptance();
      seen = signal;
      return new Promise<Completion>(() => {});
    } };
  const after = next();
  // The hung source never settles, so only the 100ms acceptance deadline can hand the request on.
  expect(await chain([hang, after], sticky, 100).complete(request, new AbortController().signal)).toEqual({ text: 'next answer' });
  expect(seen?.aborted).toBe(true);
  expect(after.complete).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
  expect(failed.mock.calls[0]![0]).toMatchObject({ code: 'timeout', message: 'kilo did not accept the request for 0.1 seconds' });
  expect(log.mock.calls.flat().join('\n')).toMatch(/grunt source: kilo failed \(timeout\)/);
});

it.each([false, true])('an accepted source may answer after the acceptance deadline (sticky=%s)', async sticky => {
  const after = next();
  const slow: Source = { id: 'kilo', available: async () => true, complete: async () => {
    providerLiveness()?.awaitAcceptance();
    providerLiveness()?.accept();
    await new Promise(resolve => setTimeout(resolve, 100));
    return { text: 'slow but healthy' };
  } };
  const pool = new Sources([slow, after], sticky ? { registry: () => registry, random: () => 0 } : undefined,
    new Set(), { acceptanceMs: 20, silenceMs: 200 });
  expect(await pool.complete(request, new AbortController().signal)).toEqual({ text: 'slow but healthy' });
  expect(after.complete).not.toHaveBeenCalled();
});

it('observes an already started request when the caller aborted before handing over its promise', async () => {
  const reason = new Error('caller stopped');
  const signal = AbortSignal.abort(reason);
  const lazy = vi.fn(async () => 'unused');
  await expect(abortable(lazy, signal)).rejects.toBe(reason);
  expect(lazy).not.toHaveBeenCalled();
  await expect(abortable(Promise.resolve('late'), signal)).rejects.toBe(reason);
  await expect(abortable(Promise.reject(new Error('late upstream failure')), signal)).rejects.toBe(reason);
  // Let any unhandled rejection reach the test runner.
  await new Promise<void>(resolve => setImmediate(resolve));
});

it('caller cancellation is not a source failure', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failed = vi.fn();
  const called = Promise.withResolvers<void>();
  const hang: Source = { id: 'kilo', reportsOutput: true, available: async () => true, failed,
    complete: (_request, signal) => new Promise<Completion>((_, reject) => {
      signal.addEventListener('abort', () => reject(new SourceError('cancelled', 'stopped')));
      called.resolve();
    }) };
  const after = next();
  const controller = new AbortController();
  const pending = chain([hang, after], false, 5000).complete(request, controller.signal);
  // Cancel only once the source is running, so the cancellation reaches the source attempt.
  await called.promise;
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(failed).not.toHaveBeenCalled();
  expect(after.complete).not.toHaveBeenCalled();
});

it('fails over once after a provider accepts and then stays silent', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const after = next(), failed = vi.fn();
  let seen: AbortSignal | undefined;
  const complete = vi.fn<Source['complete']>((_request, signal) => {
    providerLiveness()?.accept();
    seen = signal;
    return new Promise<Completion>(() => {});
  });
  const primary = { id: 'kilo', available: async () => true, complete, failed };
  expect(await chain([primary, after], false, 30).complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'next answer' });
  expect(seen?.aborted).toBe(true);
  expect(after.complete).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    code: 'timeout', message: 'kilo was silent for 0.03 seconds'
  }));
});

it('caller cancellation promptly settles a progress source that ignores its signal without retrying', async () => {
  const after = next(), failed = vi.fn(), controller = new AbortController();
  const complete = vi.fn<Source['complete']>(() => new Promise<Completion>(() => {}));
  const source: Source = { id: 'kilo', reportsProgress: true, available: async () => true, complete, failed };
  const pending = chain([source, after], false, 1000).complete(request, controller.signal);
  await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
  controller.abort(new Error('caller stopped'));
  await expect(Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('still pending'), 80))])).rejects.toThrow('caller stopped');
  expect(failed).not.toHaveBeenCalled();
  expect(after.complete).not.toHaveBeenCalled();
});

it.each(['budget', 'client'] as const)('records %s cancellation without counting a provider failure', async kind => {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-cancel-'));
  const diagnostics = await DiagnosticsStore.open({ directory });
  const started = Promise.withResolvers<void>();
  const failed = vi.fn();
  const primary = { id: 'kilo', inferenceOnly: true, available: async () => true, failed,
    complete: (_request: ModelRequest, signal: AbortSignal) => new Promise<Completion>((_, reject) => {
      // A transport may surface a generic HTTP failure during cancellation.
      signal.addEventListener('abort', () => reject(new SourceError('upstream', 'late HTTP error',
        undefined, undefined, { httpStatus: 502 })), { once: true });
      started.resolve();
    }) };
  const backup = { ...next(), inferenceOnly: true };
  const pool = new Sources([primary, backup], { registry: () => registry, random: () => 0,
    failedAttemptBudgetMs: kind === 'budget' ? 60 : 1000 });
  pool.setDiagnostics(diagnostics);
  const controller = new AbortController();
  try {
    await pool.available(backup);
    const result = pool.complete(request, controller.signal).catch(error => error);
    await started.promise;
    if (kind === 'client') controller.abort();
    expect(await result).toMatchObject(kind === 'budget' ? { code: 'timeout' } : { name: 'AbortError' });
    await vi.waitFor(async () => {
      const { events } = await diagnostics.list({ source: primary.id });
      const attempt = events.find(event => event.type === 'attempt.finish');
      expect(attempt).toMatchObject({ outcome: 'cancelled', errorCode: 'cancelled' });
      expect(attempt).not.toHaveProperty('httpStatus');
      expect(events.some(event => event.type === 'attempt.failure')).toBe(false);
    });
    expect(failed).not.toHaveBeenCalled();
    expect(pool.status().sources.find(source => source.id === primary.id)).not.toHaveProperty('retryAt');
  } finally {
    await pool.close();
    await diagnostics.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports the default timing windows', () => {
  expect(PROVIDER_TIMING).toEqual({ acceptanceMs: 30000, silenceMs: 90000 });
  expect(ATTEMPT_ACCEPTANCE_MS).toBe(30000);
  expect(MAX_FAILED_ATTEMPT_BUDGET_MS).toBe(45000);
  expect(TOOL_PRE_COMMIT_STALL_MS).toBe(90000);
  expect(RECOVERY_TOOL_PRE_COMMIT_STALL_MS).toBe(30000);
  const sources = new Sources([next()]);
  expect(sources.observationConfig()).toMatchObject({
    providerAcceptanceMs: 30000,
    providerSilenceMs: 90000,
    configuredSources: [{ id: 'opencode' }]
  });
});

it.each([
  { id: 'millionseek', acceptanceMs: 120_000, acceptanceTimeoutMs: new DeclarativeApi('millionseek').acceptanceTimeoutMs },
  { id: 'opencode', acceptanceMs: 30_000 },
  { id: 'custom', acceptanceMs: 45_000, acceptanceTimeoutMs: 45_000 }
])('$id allows $acceptanceMs ms to accept without extending the silence deadline', async ({ id, acceptanceMs, acceptanceTimeoutMs }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const started = Promise.withResolvers<void>();
  let accept: (() => void) | undefined;
  const primary: Source = { id, acceptanceTimeoutMs, available: async () => true, complete: async () => {
    const liveness = providerLiveness()!;
    liveness.awaitAcceptance();
    accept = liveness.accept;
    started.resolve();
    return new Promise<Completion>(() => {});
  } };
  const pool = new Sources([primary]);
  const pending = pool.complete({ ...request, model: id }, new AbortController().signal).catch(error => error);
  await started.promise;
  await vi.advanceTimersByTimeAsync(acceptanceMs - 1);
  if (id === 'millionseek') {
    accept!();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(await pending).toMatchObject({ code: 'timeout', message: 'millionseek was silent for 90 seconds' });
  } else {
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ code: 'timeout', message: `${id} did not accept the request for ${acceptanceMs / 1000} seconds` });
  }
});

it.each([false, true])('requires a matching ACP update, then treats raw stdout as activity (accepted=%s)', async accepted => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  child.stdin.once('finish', () => child.emit('close', 0));
  const frame = (message: object) => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n';
  const update = (sessionId: string) => frame({ method: 'session/update', params: {
    sessionId, update: { sessionUpdate: 'agent_thought_chunk' }
  } });
  const sent = Promise.withResolvers<number>();
  child.stdin.on('data', part => sent.resolve(JSON.parse(String(part)).id));
  const primary: Source = { id: 'kilo', inferenceOnly: true, available: async () => true,
    complete: async (_request, signal) => {
      const acp = await openAcpClient('fixture', [], {
        source: 'kilo', cwd: '/tmp', env: {}, signal, timeoutMs: false, spawnChild: () => child as unknown as ChildProcess
      });
      try {
        await acp.request('session/prompt', { sessionId: 'session' });
        return { text: 'ACP answer' };
      } finally { await acp.close(); }
    } };
  const after = next();
  const pool = new Sources([primary, after], undefined, new Set(), { acceptanceMs: 15, silenceMs: 90 });
  try {
    const result = pool.complete(request, new AbortController().signal);
    const id = await sent.promise;
    await vi.advanceTimersByTimeAsync(10);
    child.stdout.write(update(accepted ? 'session' : 'other'));
    if (accepted) {
      await vi.advanceTimersByTimeAsync(80);
      const answer = frame({ id, result: { stopReason: 'end_turn' } });
      child.stdout.write(answer.slice(0, 10));
      await vi.advanceTimersByTimeAsync(80);
      child.stdout.write(answer.slice(10));
      await expect(result).resolves.toEqual({ text: 'ACP answer' });
      expect(after.complete).not.toHaveBeenCalled();
    } else {
      await vi.advanceTimersByTimeAsync(6);
      await expect(result).resolves.toEqual({ text: 'next answer' });
    }
  } finally { await pool.close(); }
});

it('allows a large coding request to finish on its fallback at the observed provider latencies', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const firstStarted = Promise.withResolvers<void>(), fallbackStarted = Promise.withResolvers<void>();
  const failed = vi.fn();
  const primary: Source = {
    id: 'kilo', inferenceOnly: true, supportsFunctionTools: true, available: async () => true, failed,
    complete: async () => {
      firstStarted.resolve();
      await new Promise(resolve => setTimeout(resolve, 26_000));
      throw new SourceError('upstream', 'temporary provider error', undefined, undefined, { httpStatus: 503 });
    }
  };
  const fallback: Source = {
    id: 'opencode', inferenceOnly: true, supportsFunctionTools: true, available: async () => true,
    complete: async () => {
      providerLiveness()?.accept();
      fallbackStarted.resolve();
      await new Promise(resolve => setTimeout(resolve, 38_000));
      return { text: 'continued coding' };
    }
  };
  const pool = new Sources([primary, fallback], {
    registry: () => registry, random: () => 0
  });
  const result = pool.complete({
    ...request, messages: [{ role: 'user', content: 'x'.repeat(102_748) }],
    tools: [{ type: 'function', function: { name: 'read' } }]
  }, new AbortController().signal).catch(error => error);
  try {
    await firstStarted.promise;
    await vi.advanceTimersByTimeAsync(26_000);
    await fallbackStarted.promise;
    await vi.advanceTimersByTimeAsync(38_000);
    expect(await result).toEqual({ text: 'continued coding' });
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'upstream', diagnostics: { httpStatus: 503 } }));
  } finally {
    await pool.close();
  }
});

it('bounds repeated deadline failover chains to failedAttemptBudgetMs while preserving fast quota failovers and replay safety', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ids = ['beatapi', 'zro', 'runcrate', 'kilo'] as const;
  const adapters = ids.map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, fit: 'great' as const, weight: 0.25 }));
  const calls: string[] = [];
  let firstCallAt: number | undefined;
  const hang = (id: string): Source => ({
    id,
    inferenceOnly: true,
    reportsOutput: true,
    available: async () => true,
    complete: vi.fn((_req, signal) => {
      calls.push(id);
      firstCallAt ??= Date.now();
      return new Promise<Completion>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  });
  const pool = new Sources(ids.map(hang), {
    registry: () => ({ ...legacyKiloRegistry, adapters }),
    random: () => 0,
    failedAttemptBudgetMs: 90
  }, new Set(), 50);
  try {
    const { result, finishedAt } = await onFakeClock(() => pool.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(result).toMatchObject({
      code: 'timeout',
      replay: 'safe',
      diagnostics: { failureReason: 'deadline' }
    });
    // Two 50ms hangs exceed the 90ms failed-attempt budget and stop the chain before burning routes 3 and 4.
    expect(calls).toEqual(['beatapi', 'zro']);
    // Measured on the fake clock from the first attempt, so setup work before it cannot count.
    expect(finishedAt - firstCallAt!).toBeLessThan(150);
  } finally {
    await pool.close();
  }

  // Fast quota failures stay well under the time budget and still traverse every route to reach the healthy tail.
  const quotaFail = (id: string): Source => ({
    id,
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async () => { throw new SourceError('quota', `${id} limited`, 60); })
  });
  const tail: Source = {
    id: 'kilo',
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async () => ({ text: 'kilo answered' }))
  };
  const fastPool = new Sources([quotaFail('beatapi'), quotaFail('zro'), quotaFail('runcrate'), tail], {
    registry: () => admitListed({ ...legacyKiloRegistry, adapters }),
    random: () => 0,
    failedAttemptBudgetMs: 1000
  });
  try {
    expect(await fastPool.complete(request, AbortSignal.timeout(2000))).toEqual({ text: 'kilo answered' });
    expect(tail.complete).toHaveBeenCalledOnce();
  } finally {
    await fastPool.close();
  }
});

it('enforces the recovery time ceiling live while a first or follow-up attempt hangs and retains the stream replay guard', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ids = ['beatapi', 'zro', 'runcrate'] as const;
  const adapters = ids.map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, fit: 'great' as const, weight: 1 / 3 }));

  // 1. First attempt hangs with the 90s silence window while failedAttemptBudgetMs is 70ms:
  //    aborted live at ~70ms without waiting for 90s or dispatching a second route.
  let firstAborted = false;
  let attemptAt: number | undefined;
  const firstHang: Source = {
    id: 'beatapi', inferenceOnly: true, reportsOutput: true, available: async () => true,
    complete: vi.fn((_req, signal) => new Promise<Completion>((_resolve, reject) => {
      attemptAt = Date.now();
      signal.addEventListener('abort', () => { firstAborted = true; reject(signal.reason); }, { once: true });
    }))
  };
  const neverCalled: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => ({ text: 'ok' })) };
  const firstPool = new Sources([firstHang, neverCalled], {
    registry: () => ({ ...legacyKiloRegistry, adapters: adapters.slice(0, 2) }),
    random: () => 0,
    failedAttemptBudgetMs: 70
  });
  try {
    const { result, finishedAt } = await onFakeClock(() => firstPool.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(result).toMatchObject({
      code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' }
    });
    expect(finishedAt - attemptAt!).toBeLessThan(100);
    expect(firstAborted).toBe(true);
    expect(neverCalled.complete).not.toHaveBeenCalled();
    expect(firstPool.status().sources.find(source => source.id === 'beatapi')).not.toHaveProperty('retryAt');
  } finally {
    await firstPool.close();
  }

  // 2. Follow-up attempt hangs across remaining budget: attempt 1 burns 60ms of a 110ms budget, leaving 50ms;
  //    attempt 2 has a 90s timeout and hangs -> cut off live at ~50ms remaining (never burning 90s or trying attempt 3).
  let secondAborted = false;
  const slowFail1: Source = {
    id: 'beatapi', inferenceOnly: true, reportsOutput: true, available: async () => true,
    complete: vi.fn(async () => {
      attemptAt = Date.now();
      await new Promise(resolve => setTimeout(resolve, 60));
      throw new SourceError('upstream', 'slow 503', undefined, undefined, { httpStatus: 503 });
    })
  };
  const hang2: Source = {
    id: 'zro', inferenceOnly: true, reportsOutput: true, available: async () => true,
    complete: vi.fn((_req, signal) => new Promise<Completion>((_resolve, reject) => {
      signal.addEventListener('abort', () => { secondAborted = true; reject(signal.reason); }, { once: true });
    }))
  };
  const third: Source = { id: 'runcrate', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => ({ text: 'third' })) };
  const followPool = new Sources([slowFail1, hang2, third], {
    registry: () => ({ ...legacyKiloRegistry, adapters }),
    random: () => 0,
    failedAttemptBudgetMs: 110
  });
  try {
    const { result, finishedAt } = await onFakeClock(() => followPool.complete(request, AbortSignal.timeout(2000)).catch(e => e));
    expect(result).toMatchObject({
      code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' }
    });
    expect(finishedAt - attemptAt!).toBeLessThan(150);
    expect(secondAborted).toBe(true);
    expect(third.complete).not.toHaveBeenCalled();
    expect(followPool.status().sources.find(source => source.id === 'beatapi')?.retryAt).toBeGreaterThan(Date.now());
    expect(followPool.status().sources.find(source => source.id === 'zro')).not.toHaveProperty('retryAt');
  } finally {
    await followPool.close();
  }

  // 3. Stream replay guard retained: once stream text has been emitted to the client, the pre-output budget timer is cleared
  //    and a mid-stream failure never replays onto another provider.
  const emitted: string[] = [];
  const streamFail: Source = {
    id: 'beatapi', inferenceOnly: true, reportsOutput: true, reportsProgress: true, available: async () => true,
    complete: vi.fn(async (_req, _signal, output) => {
      output?.();
      emitStreamText('Visible chunk');
      await new Promise(resolve => setTimeout(resolve, 90));
      throw new SourceError('upstream', 'mid-stream reset');
    })
  };
  const streamBackup: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => ({ text: 'must not replay' })) };
  const streamPool = new Sources([streamFail, streamBackup], {
    registry: () => ({ ...legacyKiloRegistry, adapters: adapters.slice(0, 2) }),
    random: () => 0,
    failedAttemptBudgetMs: 40
  });
  try {
    const { result } = await onFakeClock(() => streamPool.complete({ ...request, stream: true }, AbortSignal.timeout(2000), (_src, text) => {
      emitted.push(text);
      return true;
    }).catch(e => e));
    expect(result).toMatchObject({ code: 'upstream', replay: 'unsafe' });
    expect(emitted).toEqual(['Visible chunk']);
    expect(streamBackup.complete).not.toHaveBeenCalled();
  } finally {
    await streamPool.close();
  }
});

it('keeps the recovery timer armed over HTTP through progress-only and buffered-preamble stalls until a visible chunk is accepted or completion validates', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ids = ['beatapi', 'zro'] as const;
  const adapters = ids.map(id => ({ ...legacyKiloRegistry.adapters.find(a => a.id === id)!, fit: 'great' as const, weight: 0.5 }));
  const readTool = { type: 'function' as const, function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };

  const runHttpCase = async (options: {
    mode: 'silent' | 'progress-only' | 'buffered-preamble-auto' | 'buffered-preamble-required' | 'visible-accepted';
  }) => {
    let aborted = false;
    const primary: Source = {
      id: 'beatapi',
      supportsFunctionTools: true,
      inferenceOnly: true,
      reportsOutput: true,
      reportsProgress: true,
      available: async () => true,
      complete: vi.fn((_req, signal, output) => new Promise<Completion>((resolve, reject) => {
        const onAbort = () => {
          aborted = true;
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (options.mode === 'progress-only') {
          output?.();
          emitStreamReasoning('thinking without visible client output...');
        } else if (options.mode === 'buffered-preamble-auto') {
          emitStreamText('Checking file...');
        } else if (options.mode === 'buffered-preamble-required') {
          output?.();
          emitStreamText('x'.repeat(300));
        } else if (options.mode === 'visible-accepted') {
          output?.();
          emitStreamText('Visible streamed answer');
          const finishTimer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve({ text: 'Visible streamed answer' });
          }, 110);
          signal.addEventListener('abort', () => clearTimeout(finishTimer), { once: true });
        }
      }))
    };
    const backup: Source = {
      id: 'zro',
      supportsFunctionTools: true,
      inferenceOnly: true,
      available: async () => true,
      complete: vi.fn(async () => ({ text: 'backup' }))
    };
    const pool = new Sources([primary, backup], {
      registry: () => ({ ...legacyKiloRegistry, adapters }),
      random: () => 0,
      failedAttemptBudgetMs: 45
    });
    const app = createLocalApp(pool);
    try {
      const payload: Record<string, unknown> = {
        model: 'grunt',
        cwd: '/tmp',
        stream: true,
        messages: [{ role: 'user', content: 'run check' }]
      };
      if (options.mode === 'buffered-preamble-auto') {
        payload.tools = [readTool];
        payload.tool_choice = 'auto';
      } else if (options.mode === 'buffered-preamble-required') {
        payload.tools = [readTool];
        payload.tool_choice = 'required';
      }
      const started = Date.now();
      const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const text = await response.text();
      return { status: response.status, elapsedMs: Date.now() - started, aborted, text, backupCalls: vi.mocked(backup.complete).mock.calls.length };
    } finally {
      await pool.close();
    }
  };

  for (const mode of ['silent', 'progress-only', 'buffered-preamble-auto', 'buffered-preamble-required'] as const) {
    const result = await runHttpCase({ mode });
    expect(result.status, mode).toBe(504);
    expect(result.aborted, mode).toBe(true);
    expect(result.elapsedMs, mode).toBeLessThan(400);
    expect(result.backupCalls, mode).toBe(0);
    expect(result.text, mode).toContain('Failed-attempt recovery budget');
  }

  // Once the HTTP handler accepts a visible chunk, the recovery timer disarms so the stream finishes past the budget.
  const accepted = await runHttpCase({ mode: 'visible-accepted' });
  expect(accepted.status).toBe(200);
  expect(accepted.aborted).toBe(false);
  expect(accepted.text).toContain('Visible streamed answer');
  expect(accepted.backupCalls).toBe(0);
});

it('keeps bare HTTP 200 SSE headers in awaitingAcceptance and aborts at acceptanceMs rather than headers plus silenceMs', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failed = vi.fn();
  const headersSent = Promise.withResolvers<void>();
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const cancel = vi.fn(() => clearInterval(keepalive));
  const primary: Source = {
    id: 'kilo',
    inferenceOnly: true,
    reportsProgress: true,
    available: async () => true,
    failed,
    complete: async (_req, signal) => {
      const fetcher = diagnosticFetch(async () => {
        await new Promise(resolve => setTimeout(resolve, 15_000));
        headersSent.resolve();
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            keepalive = setInterval(() => controller.enqueue(new TextEncoder().encode(': keepalive\n\n')), 2_000);
          },
          cancel
        }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }, 'kilo', 'chat.completions', true);
      const response = await fetcher('https://provider.example/v1/chat/completions', { method: 'POST', signal });
      return readOpenAiStream(response, undefined, signal);
    }
  };
  const backup = next();
  const pool = new Sources([primary, backup], undefined, new Set(), { acceptanceMs: 30_000, silenceMs: 90_000 });
  try {
    const pending = pool.complete(request, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(15_000);
    await headersSent.promise;
    // 14.999s after headers (29.999s total): still awaiting real model output.
    await vi.advanceTimersByTimeAsync(14_999);
    expect(failed).not.toHaveBeenCalled();
    expect(backup.complete).not.toHaveBeenCalled();
    // At 30s total (acceptanceMs), abort and fail over instead of waiting 15s + 90s.
    await vi.advanceTimersByTimeAsync(2);
    await expect(pending).resolves.toEqual({ text: 'next answer' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      code: 'timeout',
      message: 'kilo did not accept the request for 30 seconds'
    }));
    expect(backup.complete).toHaveBeenCalledOnce();
  } finally {
    clearInterval(keepalive);
    await pool.close();
  }
});

it.each(['silence', 'upstream'] as const)('starts a clean recovery window when attempt 1 fails mid-stream (%s) past failedAttemptBudgetMs, while still bounding accepted recovery retries', async kind => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const started = Promise.withResolvers<void>();
  const primary: Source = {
    id: 'kilo',
    inferenceOnly: true,
    reportsProgress: true,
    available: async () => true,
    complete: async (_req, signal) => {
      const liveness = providerLiveness()!;
      liveness.awaitAcceptance();
      started.resolve();
      await new Promise(resolve => setTimeout(resolve, 10_000));
      liveness.accept();
      if (kind === 'silence') {
        return new Promise<Completion>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      await new Promise(resolve => setTimeout(resolve, 50_000));
      const failure = new SourceError('upstream', 'kilo returned an upstream stream error', undefined, undefined, {
        transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions', httpStatus: 200, failureReason: 'stream_format', streamCause: 'error_event'
      });
      failure.replay = 'safe';
      throw failure;
    }
  };
  const backup = { ...next(), inferenceOnly: true };
  const pool = new Sources([primary, backup], {
    registry: () => registry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  }, new Set(), { acceptanceMs: 30_000, silenceMs: 50_000 });
  try {
    const pending = pool.complete(request, new AbortController().signal);
    await started.promise;
    // Attempt 1 accepts at 10s, then fails replayably at 60s (> 45s failedAttemptBudgetMs).
    // Recovery starts cleanly so the healthy backup still gets a turn instead of 504 after 1 route.
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toEqual({ text: 'next answer' });
    expect(backup.complete).toHaveBeenCalledOnce();
  } finally {
    await pool.close();
  }

  // Once already in recovery (attempt 2+), a post-acceptance failure past the 45s recovery deadline still stops recovery.
  const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
  const triRegistry = admitListed({ ...legacyKiloRegistry, adapters: [...registry.adapters, { ...zroAdapter, weight: 0.5 }] });
  const fastFail: Source = {
    id: 'kilo',
    inferenceOnly: true,
    available: async () => true,
    complete: vi.fn(async () => { throw new SourceError('upstream', 'fast fail'); })
  };
  const recoveryStarted = Promise.withResolvers<void>();
  const slowRecovery: Source = {
    id: 'opencode',
    inferenceOnly: true,
    reportsProgress: true,
    available: async () => true,
    complete: async (_req, signal) => {
      const liveness = providerLiveness()!;
      liveness.awaitAcceptance();
      recoveryStarted.resolve();
      await new Promise(resolve => setTimeout(resolve, 10_000));
      liveness.accept();
      if (kind === 'silence') {
        return new Promise<Completion>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      await new Promise(resolve => setTimeout(resolve, 50_000));
      const failure = new SourceError('upstream', 'opencode returned an upstream stream error', undefined, undefined, {
        transport: 'http', httpMethod: 'POST', endpointLabel: 'chat.completions', httpStatus: 200, failureReason: 'stream_format', streamCause: 'error_event'
      });
      failure.replay = 'safe';
      throw failure;
    }
  };
  const third: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => ({ text: 'third' })) };
  const triPool = new Sources([fastFail, slowRecovery, third], {
    registry: () => triRegistry,
    random: () => 0,
    failedAttemptBudgetMs: 45_000
  }, new Set(), { acceptanceMs: 30_000, silenceMs: 50_000 });
  try {
    const pending = triPool.complete(request, new AbortController().signal).catch(error => error);
    await recoveryStarted.promise;
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await pending;
    expect(error).toMatchObject({
      code: 'timeout',
      replay: 'safe',
      diagnostics: { failureReason: 'deadline' }
    });
    expect(error.message).toContain('Failed-attempt recovery budget (45s) exhausted after 2 routes');
    expect(third.complete).not.toHaveBeenCalled();
  } finally {
    await triPool.close();
  }
});
