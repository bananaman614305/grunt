import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_IDLE_MS, FIRST_OUTPUT_MS, Sources, SourceError, emitStreamReasoning, emitStreamText } from './source.js';
import type { Completion, ModelRequest, Source } from './source.js';
import { HEDGE_AFTER_MS, MAX_FAILED_ATTEMPT_BUDGET_MS } from './routing.js';
import { createLocalApp } from './api.js';
import { admitListed } from './fixtures/admitted-models.js';
import { bundledRegistry } from '../registry.js';

const opencode = bundledRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
const registry = { ...bundledRegistry, adapters: [{ ...opencode, id: 'kilo', install: 'builtin:kilo', weight: 0.5 }, { ...opencode, weight: 0.5 }] };
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'Finish the task' }], cwd: '/tmp', tools: [], stream: false };
const chain = (sources: Source[], sticky: boolean, deadline: number) =>
  new Sources(sources, sticky ? { registry: () => registry, random: () => 0 } : undefined, new Set(), deadline);
const next = () => ({ id: 'opencode', available: async () => true, complete: vi.fn(async () => ({ text: 'next answer' })) });
let log: ReturnType<typeof vi.spyOn>;
afterEach(() => { log?.mockRestore(); vi.unstubAllEnvs(); vi.useRealTimers(); });

it.each([false, true])('a source with no first output falls through to the next source at the deadline (sticky=%s)', async sticky => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  let seen: AbortSignal | undefined;
  const failed = vi.fn();
  const hang: Source = { id: 'kilo', reportsOutput: true, available: async () => true, failed,
    complete: (_request, signal) => { seen = signal; return new Promise<Completion>(() => {}); } };
  const after = next();
  const started = Date.now();
  expect(await chain([hang, after], sticky, 100).complete(request, new AbortController().signal)).toEqual({ text: 'next answer' });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(seen?.aborted).toBe(true);
  expect(after.complete).toHaveBeenCalledOnce();
  expect(failed).toHaveBeenCalledOnce();
  expect(failed.mock.calls[0]![0]).toMatchObject({ code: 'timeout', message: 'kilo produced no output within 0.1 seconds' });
  expect(log.mock.calls.flat().join('\n')).toMatch(/grunt source: kilo failed \(timeout\)/);
});

it.each([false, true])('a source that produces first output before the deadline is not cut off (sticky=%s)', async sticky => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failed = vi.fn();
  const slow: Source = { id: 'kilo', reportsOutput: true, available: async () => true, failed,
    complete: async (_request, signal, output) => {
      await new Promise(resolve => setTimeout(resolve, 20)); output!();
      await new Promise(resolve => setTimeout(resolve, 300));
      signal.throwIfAborted();
      return { text: 'slow but healthy' };
    } };
  const after = next();
  expect(await chain([slow, after], sticky, 100).complete(request, new AbortController().signal)).toEqual({ text: 'slow but healthy' });
  expect(after.complete).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
});

it('a source that does not report output keeps only its own timeouts', async () => {
  const quiet: Source = { id: 'kilo', available: async () => true,
    complete: async () => { await new Promise(resolve => setTimeout(resolve, 300)); return { text: 'own timeout only' }; } };
  const after = next();
  expect(await chain([quiet, after], false, 100).complete(request, new AbortController().signal)).toEqual({ text: 'own timeout only' });
  expect(after.complete).not.toHaveBeenCalled();
});

it('caller cancellation is not a source failure', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failed = vi.fn();
  const hang: Source = { id: 'kilo', reportsOutput: true, available: async () => true, failed,
    complete: (_request, signal) => new Promise<Completion>((_, reject) => signal.addEventListener('abort', () => reject(new SourceError('cancelled', 'stopped')))) };
  const after = next();
  const controller = new AbortController();
  const pending = chain([hang, after], false, 5000).complete(request, controller.signal);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(failed).not.toHaveBeenCalled();
  expect(after.complete).not.toHaveBeenCalled();
});

it('arms the deadline before synchronous first output and preserves legacy first-output-only sources', async () => {
  const after = next();
  const complete = vi.fn<Source['complete']>(async (_request, signal, output) => {
    output!();
    await new Promise(resolve => setTimeout(resolve, 100));
    signal.throwIfAborted();
    return { text: 'synchronous start, healthy finish' };
  });
  const source: Source = { id: 'kilo', reportsOutput: true, available: async () => true, complete };
  expect(await chain([source, after], false, 30).complete(request, AbortSignal.timeout(1000)))
    .toEqual({ text: 'synchronous start, healthy finish' });
  expect(complete).toHaveBeenCalledOnce();
  expect(after.complete).not.toHaveBeenCalled();
});

it('falls back once when a progress-reporting source starts output then stalls', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const after = next(), failed = vi.fn();
  let seen: AbortSignal | undefined;
  const complete = vi.fn<Source['complete']>((_request, signal, output) => {
    seen = signal; output!();
    return new Promise<Completion>(() => {});
  });
  const source = { id: 'kilo', reportsOutput: true, reportsProgress: true, available: async () => true, complete, failed };
  expect(await chain([source, after], false, 30).complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'next answer' });
  expect(seen?.aborted).toBe(true);
  expect(complete).toHaveBeenCalledOnce();
  expect(after.complete).toHaveBeenCalledOnce();
  expect(failed.mock.calls[0]![0]).toMatchObject({ code: 'timeout', message: 'kilo produced no further output within 0.03 seconds' });
});

it('keeps a slow reasoning stream alive while meaningful progress continues', async () => {
  const after = next();
  const complete = vi.fn<Source['complete']>(async (_request, signal, output) => {
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      signal.throwIfAborted(); output!();
    }
    return { text: 'reasoned answer' };
  });
  const source = { id: 'kilo', reportsOutput: true, reportsProgress: true, available: async () => true, complete };
  expect(await chain([source, after], false, 60).complete(request, AbortSignal.timeout(1000))).toEqual({ text: 'reasoned answer' });
  expect(complete).toHaveBeenCalledOnce();
  expect(after.complete).not.toHaveBeenCalled();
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

it('awaits legacy native-adapter cancellation cleanup before settling without fallback', async () => {
  const after = next(), failed = vi.fn(), controller = new AbortController();
  let finishCleanup!: () => void, cleaned = false, settled = false;
  const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
  const complete = vi.fn<Source['complete']>((_request, signal) => new Promise<Completion>((_resolve, reject) => {
    signal.addEventListener('abort', () => { void cleanup.then(() => { cleaned = true; reject(signal.reason); }); }, { once: true });
  }));
  const source: Source = { id: 'kilo', reportsOutput: true, available: async () => true, complete, failed };
  const pending = chain([source, after], false, 1000).complete(request, controller.signal).catch(error => { settled = true; return error; });
  await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
  const reason = new Error('caller stopped'); controller.abort(reason);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(settled).toBe(false); expect(cleaned).toBe(false);
  finishCleanup();
  expect(await pending).toBe(reason); expect(cleaned).toBe(true);
  expect(failed).not.toHaveBeenCalled();
  expect(after.complete).not.toHaveBeenCalled();
});

it('retains the initial watchdog when a legacy adapter ignores caller cancellation before output', async () => {
  const after = next(), failed = vi.fn(), controller = new AbortController();
  const complete = vi.fn<Source['complete']>(() => new Promise<Completion>(() => {}));
  const source: Source = { id: 'kilo', reportsOutput: true, available: async () => true, complete, failed };
  const pending = chain([source, after], false, 80).complete(request, controller.signal);
  const rejection = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
  controller.abort();
  await rejection;
  expect(failed).not.toHaveBeenCalled();
  expect(after.complete).not.toHaveBeenCalled();
});

it('uses coding-safe default first-output, idle, hedge, and recovery-budget deadlines', () => {
  expect(FIRST_OUTPUT_MS).toBe(25000);
  expect(DEFAULT_IDLE_MS).toBe(22000);
  expect(HEDGE_AFTER_MS).toBe(10000);
  expect(MAX_FAILED_ATTEMPT_BUDGET_MS).toBe(45000);
  const progress: Source = { id: 'kilo', reportsOutput: true, reportsProgress: true, available: async () => true, complete: async () => ({ text: 'ok' }) };
  const sources = new Sources([progress]);
  expect(sources.observationConfig()).toMatchObject({
    defaultFirstOutputMs: 25000,
    configuredSources: [{ id: 'kilo', firstOutputMs: 25000, idleMs: 22000 }]
  });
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
      fallbackStarted.resolve();
      await new Promise(resolve => setTimeout(resolve, 38_000));
      return { text: 'continued coding' };
    }
  };
  const pool = new Sources([primary, fallback], {
    registry: () => registry, random: () => 0, hedgeAfterMs: 120_000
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
  const adapters = ids.map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'great' as const, weight: 0.25 }));
  const calls: string[] = [];
  const hang = (id: string): Source => ({
    id,
    inferenceOnly: true,
    reportsOutput: true,
    available: async () => true,
    complete: vi.fn((_req, signal) => {
      calls.push(id);
      return new Promise<Completion>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    })
  });
  const pool = new Sources(ids.map(hang), {
    registry: () => ({ ...bundledRegistry, adapters }),
    random: () => 0,
    hedgeAfterMs: 10_000,
    failedAttemptBudgetMs: 90
  }, new Set(), 50);
  try {
    const started = Date.now();
    await expect(pool.complete(request, AbortSignal.timeout(2000))).rejects.toMatchObject({
      code: 'timeout',
      replay: 'safe',
      diagnostics: { failureReason: 'deadline' }
    });
    // Two 50ms hangs exceed the 90ms failed-attempt budget and stop the chain before burning routes 3 and 4.
    expect(calls).toEqual(['beatapi', 'zro']);
    expect(Date.now() - started).toBeLessThan(600);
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
    registry: () => admitListed({ ...bundledRegistry, adapters }),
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
  const adapters = ids.map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'great' as const, weight: 1 / 3 }));

  // 1. First attempt hangs with a huge per-source firstOutputMs (5000ms) while failedAttemptBudgetMs is 70ms:
  //    aborted live at ~70ms without waiting for 5000ms or dispatching a second route.
  let firstAborted = false;
  const firstHang: Source = {
    id: 'beatapi', inferenceOnly: true, reportsOutput: true, firstOutputMs: 5000, available: async () => true,
    complete: vi.fn((_req, signal) => new Promise<Completion>((_resolve, reject) => {
      signal.addEventListener('abort', () => { firstAborted = true; reject(signal.reason); }, { once: true });
    }))
  };
  const neverCalled: Source = { id: 'zro', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => ({ text: 'ok' })) };
  const firstPool = new Sources([firstHang, neverCalled], {
    registry: () => ({ ...bundledRegistry, adapters: adapters.slice(0, 2) }),
    random: () => 0,
    hedgeAfterMs: 10_000,
    failedAttemptBudgetMs: 70
  });
  try {
    const t0 = Date.now();
    await expect(firstPool.complete(request, AbortSignal.timeout(2000))).rejects.toMatchObject({
      code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' }
    });
    expect(Date.now() - t0).toBeLessThan(400);
    expect(firstAborted).toBe(true);
    expect(neverCalled.complete).not.toHaveBeenCalled();
    expect(firstPool.status(false).sources.find(source => source.id === 'beatapi')).not.toHaveProperty('retryAt');
  } finally {
    await firstPool.close();
  }

  // 2. Follow-up attempt hangs across remaining budget: attempt 1 burns 60ms of a 110ms budget, leaving 50ms;
  //    attempt 2 has a 5000ms timeout and hangs -> cut off live at ~50ms remaining (never burning 5000ms or trying attempt 3).
  let secondAborted = false;
  const slowFail1: Source = {
    id: 'beatapi', inferenceOnly: true, reportsOutput: true, firstOutputMs: 5000, available: async () => true,
    complete: vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 60));
      throw new SourceError('upstream', 'slow 503', undefined, undefined, { httpStatus: 503 });
    })
  };
  const hang2: Source = {
    id: 'zro', inferenceOnly: true, reportsOutput: true, firstOutputMs: 5000, available: async () => true,
    complete: vi.fn((_req, signal) => new Promise<Completion>((_resolve, reject) => {
      signal.addEventListener('abort', () => { secondAborted = true; reject(signal.reason); }, { once: true });
    }))
  };
  const third: Source = { id: 'runcrate', inferenceOnly: true, available: async () => true, complete: vi.fn(async () => ({ text: 'third' })) };
  const followPool = new Sources([slowFail1, hang2, third], {
    registry: () => ({ ...bundledRegistry, adapters }),
    random: () => 0,
    hedgeAfterMs: 10_000,
    failedAttemptBudgetMs: 110
  });
  try {
    const t0 = Date.now();
    await expect(followPool.complete(request, AbortSignal.timeout(2000))).rejects.toMatchObject({
      code: 'timeout', replay: 'safe', diagnostics: { failureReason: 'deadline' }
    });
    expect(Date.now() - t0).toBeLessThan(450);
    expect(secondAborted).toBe(true);
    expect(third.complete).not.toHaveBeenCalled();
    expect(followPool.status(false).sources.find(source => source.id === 'beatapi')?.retryAt).toBeGreaterThan(Date.now());
    expect(followPool.status(false).sources.find(source => source.id === 'zro')).not.toHaveProperty('retryAt');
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
    registry: () => ({ ...bundledRegistry, adapters: adapters.slice(0, 2) }),
    random: () => 0,
    hedgeAfterMs: 10_000,
    failedAttemptBudgetMs: 40
  });
  try {
    await expect(streamPool.complete({ ...request, stream: true }, AbortSignal.timeout(2000), (_src, text) => {
      emitted.push(text);
      return true;
    })).rejects.toMatchObject({ code: 'upstream', replay: 'unsafe' });
    expect(emitted).toEqual(['Visible chunk']);
    expect(streamBackup.complete).not.toHaveBeenCalled();
  } finally {
    await streamPool.close();
  }
});

it('keeps the recovery timer armed over HTTP through progress-only and buffered-preamble stalls until a visible chunk is accepted or completion validates', async () => {
  log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const ids = ['beatapi', 'zro'] as const;
  const adapters = ids.map(id => ({ ...bundledRegistry.adapters.find(a => a.id === id)!, fit: 'great' as const, weight: 0.5 }));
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
      firstOutputMs: 800,
      idleMs: 800,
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
      registry: () => ({ ...bundledRegistry, adapters }),
      random: () => 0,
      hedgeAfterMs: 10_000,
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
