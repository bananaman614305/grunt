import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { createLocalApp } from './api.js';
import { ConsentSource } from './consent-source.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { DiagnosticsStore } from './diagnostics.js';
import { admitListed } from './fixtures/admitted-models.js';
import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { readOpenAiStream } from './openai-stream.js';
import { RefusalSource } from './provider-refusal.js';
import { RegistrySource } from './registry-source.js';
import { FIRST_TOOL_PRE_COMMIT_STALL_MS } from './routing.js';
import { emitStreamReasoning, emitStreamText, Sources } from './source.js';
import type { ModelRequest, Source } from './source.js';

const zroAdapter = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'zro')!;
const exaoneAdapter = { ...zroAdapter, id: 'exaone', model: 'k-exaone' };
const tools = [{ type: 'function' as const, function: { name: 'read', parameters: {
  type: 'object', properties: { path: { type: 'string' } }, required: ['path']
} } }];
const request: ModelRequest = { model: 'grunt', cwd: '/tmp', stream: true, tools, messages: [{ role: 'user', content: 'Read README.md' }] };
const reasoning = { reasoning_content: 'Still thinking' };

function streamingSource(delta: (step: number) => object, end?: { step: number; reason: string }) {
  const started = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  let interval: ReturnType<typeof setInterval> | undefined;
  const cancelled = vi.fn(() => clearInterval(interval));
  const complete = vi.fn(async (_request: ModelRequest, signal: AbortSignal) => {
    started.resolve();
    const fetch = diagnosticFetch(async () => {
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(accept); reject(signal.reason); };
        const accept = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 9_800);
        signal.addEventListener('abort', abort, { once: true });
      });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          let step = 0;
          const send = () => {
            const finishReason = step === end?.step ? end.reason : null;
            const chunk = { model: 'k-exaone', choices: [{ index: 0, delta: delta(step), finish_reason: finishReason }] };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            step++;
            if (finishReason) {
              clearInterval(interval);
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            }
          };
          interval = setInterval(send, 5_000);
          send();
        },
        cancel: cancelled
      }), { headers: { 'Content-Type': 'text/event-stream' } });
    }, 'exaone', 'chat.completions', true);
    const response = await fetch('https://api.exaone.invalid/v1/chat/completions', { method: 'POST', signal });
    return readOpenAiStream(response, 'k-exaone', signal, {
      text: text => { emitStreamText(text); },
      reasoning: text => { emitStreamReasoning(text); },
      failure: () => {}
    });
  });
  const source: Source = { id: 'exaone', supportsFunctionTools: true, inferenceOnly: true, available: async () => true, complete };
  onTestFinished(() => clearInterval(interval));
  return { source, complete, started: started.promise, cancelled };
}

function routed(primary: Source, backup?: Source, firstToolPreCommitStallMs?: number, directory?: string) {
  const registry = admitListed({ ...legacyKiloRegistry, retired: [], adapters: backup ? [exaoneAdapter, zroAdapter] : [exaoneAdapter] });
  const source = directory === undefined ? primary
    : new RegistrySource(new RefusalSource(new ConsentSource(primary, () => registry), directory), () => registry);
  const pool = new Sources(backup ? [source, backup] : [source], {
    registry: () => registry, random: () => 0, ...(firstToolPreCommitStallMs === undefined ? {} : { firstToolPreCommitStallMs })
  });
  onTestFinished(() => pool.close());
  const app = createLocalApp(pool, { cwd: '/tmp' });
  return { pool, post: (model = 'grunt', signal?: AbortSignal) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, model }),
    ...(signal === undefined ? {} : { signal })
  }) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => { vi.useRealTimers(); log.mockRestore(); });
});

it.each(['reasoning only', 'malformed tool fragments'] as const)('ends a sole inference route streaming %s with a provider timeout', async kind => {
  const stream = streamingSource(step => kind === 'reasoning only' || step === 0 || step % 2 !== 0 ? reasoning : {
    tool_calls: [{ index: 0, id: step === 2 ? 'call_bad' : '', type: 'function', function: { name: step === 2 ? 'read' : '', arguments: '{bad' } }]
  });
  const directory = await mkdtemp(join(tmpdir(), 'grunt-tool-deadline-'));
  const diagnostics = await DiagnosticsStore.open({ directory });
  onTestFinished(async () => { await diagnostics.close(); await rm(directory, { recursive: true, force: true }); });
  const { pool, post } = routed(stream.source, undefined, undefined, directory);
  pool.setDiagnostics(diagnostics);

  let settled = false;
  const response = post().finally(() => { settled = true; });
  await stream.started;
  await vi.advanceTimersByTimeAsync(FIRST_TOOL_PRE_COMMIT_STALL_MS - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled).toBe(true);
  const result = await response;
  expect(result.status).toBe(504);
  await expect(result.json()).resolves.toMatchObject({ error: {
    code: 'timeout', message: 'exaone did not produce visible output or a valid tool reply within 120 seconds',
    retry: { retryable: false, reason: 'timeout' }
  } });
  expect(stream.complete).toHaveBeenCalledOnce();
  expect(stream.cancelled).toHaveBeenCalledOnce();
  expect(pool.observationRoutes().find(row => row.id === 'exaone')?.cooldown).toMatchObject({ reason: 'timeout' });
  const { events } = await diagnostics.list();
  expect(events.filter(event => event.type === 'attempt.finish')).toMatchObject([
    { source: 'exaone', outcome: 'failed', errorCode: 'timeout', failureReason: 'deadline' }
  ]);
  expect(events.filter(event => event.type === 'request.finish')).toMatchObject([{ outcome: 'failed', errorCode: 'timeout' }]);
});

it('allows a valid call with slowly delivered arguments to finish after 90 seconds', async () => {
  const argPieces = ['{"path":"', ...'docs/very-long-ref', '"}'];
  const stream = streamingSource(step => ({ tool_calls: [{ index: 0, ...(step === 0 ? { id: 'call_slow', type: 'function' } : {}),
    function: { ...(step === 0 ? { name: 'read' } : {}), arguments: argPieces[step] }
  }] }), { step: argPieces.length - 1, reason: 'tool_calls' });
  const { post } = routed(stream.source);
  const response = post();
  await stream.started;
  await vi.advanceTimersByTimeAsync(110_000);
  const result = await response;
  expect(result.status).toBe(200);
  expect(await result.text()).toContain('call_slow');
  expect(stream.complete).toHaveBeenCalledOnce();
  expect(stream.cancelled).not.toHaveBeenCalled();
});

it('fails over when a backup cooldown expires after the 90-second cap', async () => {
  const stream = streamingSource(() => reasoning);
  const retryAt = Date.now() + 95_000;
  const backup: Source = { id: 'zro', inferenceOnly: true, supportsFunctionTools: true, available: async () => true,
    localLimit: () => Date.now() < retryAt ? { reason: 'local_pacing', retryAt } : undefined,
    complete: vi.fn(async () => ({ text: 'Recovered from the stalled route' }))
  };
  const { post } = routed(stream.source, backup);
  const response = post();
  await stream.started;
  await vi.advanceTimersByTimeAsync(94_999);
  expect(stream.cancelled).not.toHaveBeenCalled();
  expect(backup.complete).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2);
  expect(backup.complete).toHaveBeenCalledOnce();
  expect(stream.cancelled).toHaveBeenCalledOnce();
  const result = await response;
  expect(result.status).toBe(200);
  expect(result.headers.get('x-grunt-source')).toBe('zro');
});

it('keeps an explicitly named route running beyond the automatic deadline', async () => {
  const stream = streamingSource(step => step === 25 ? { content: 'Named route finished' } : reasoning, { step: 25, reason: 'stop' });
  const { post } = routed(stream.source, undefined, 90_000);
  const response = post('exaone');
  await stream.started;
  await vi.advanceTimersByTimeAsync(135_000);
  const result = await response;
  expect(result.status).toBe(200);
  expect(await result.text()).toContain('Named route finished');
  expect(stream.cancelled).not.toHaveBeenCalled();
});

it('cancels a sole stalled stream on caller cancellation without a provider cooldown', async () => {
  const stream = streamingSource(() => reasoning);
  const { pool } = routed(stream.source, undefined, 90_000);
  const controller = new AbortController();
  const response = pool.complete(request, controller.signal).catch(error => error);
  await stream.started;
  await vi.advanceTimersByTimeAsync(45_000);
  controller.abort();
  expect(await response).toBe(controller.signal.reason);
  expect(pool.observationRoutes().find(row => row.id === 'exaone')?.cooldown).toBeNull();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(stream.complete).toHaveBeenCalledOnce();
  expect(stream.cancelled).toHaveBeenCalledOnce();
  expect(pool.observationRoutes().find(row => row.id === 'exaone')?.cooldown).toBeNull();
});
