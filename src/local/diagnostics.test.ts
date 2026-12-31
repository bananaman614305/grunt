import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import { mkdtemp, realpath, rm, stat, chmod, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createClient } from '@libsql/client';
import { ID_PATTERN } from '../registry.js';
import { DiagnosticsStore } from './diagnostics.js';
import { aggregateDiagnosticMetrics } from './diagnostic-metrics.js';
import { readOpenAiStream } from './openai-stream.js';
import { selectedReply } from './selected-chat.js';
import { diagnosticFetch, diagnosticIdentifier, observeAttemptDispatch, observeServedModel, recordAttemptFailure, sanitizeDiagnosticEvent, sanitizeSafeDiagnosticMetadata, withDiagnosticContext } from './diagnostic-types.js';
import type { DiagnosticEvent } from './diagnostic-types.js';
import { Sources, SourceError, preventReplay } from './source.js';
import type { ModelRequest, Source, Completion } from './source.js';
import { createLocalApp } from './api.js';
import { observeAvailabilityFailure } from './provider-error.js';
import { buildRecoveryAudit } from '../recovery-audit.js';

const directories: string[] = [], stores: DiagnosticsStore[] = [];
const event = (patch: Partial<DiagnosticEvent> = {}): DiagnosticEvent => ({ version: 1, id: randomUUID(), at: Date.now(), type: 'attempt.finish', requestId: randomUUID(), kind: 'user', source: 'kilo', outcome: 'passed', ...patch });
async function directory() { const path = await mkdtemp(join(await realpath(tmpdir()), 'grunt-diagnostics-')); directories.push(path); return path; }
async function store(path?: string, options: { maxEvents?: number; maxAgeMs?: number; now?: () => number } = {}) { const value = await DiagnosticsStore.open({ directory: path ?? await directory(), ...options }); stores.push(value); return value; }
const request: ModelRequest = { model: 'grunt', messages: [{ role: 'user', content: 'SECRET_PROMPT_CONTENT' }], cwd: '/private/SECRET_PROJECT', stream: false, tools: [] };
const source = (id: string, complete: Source['complete'] = async () => ({ text: 'SECRET_ANSWER_CONTENT' })): Source => ({ id, available: vi.fn(async () => true), complete: vi.fn(complete) });
afterEach(async () => { await Promise.all(stores.splice(0).map(value => value.close())); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); vi.restoreAllMocks(); });

it('projects only allowed metadata and rejects credential-bearing model and endpoint values', () => {
  expect(diagnosticIdentifier).toBe(ID_PATTERN);
  const base = event();
  for (const model of ['https://secret.example/path', 'file:///private/code', 'vault://credential/key', 'Bearer secret', 'sk-abcdefghijklmnopqrstuvwxyz', 'model?token=secret', 'private model', 'user@example.com']) {
    expect(sanitizeDiagnosticEvent({ ...base, model, endpointLabel: 'https://secret.example', authorization: 'Bearer SECRET', cwd: '/private', text: 'SECRET' })).toEqual(base);
  }
  expect(sanitizeDiagnosticEvent({ ...base, id: 'SECRET' })).toBeNull();
  expect(sanitizeDiagnosticEvent({ ...base, model: 'particle-ai/particle-1:free' })).toMatchObject({ model: 'particle-ai/particle-1:free' });
  expect(sanitizeSafeDiagnosticMetadata({ httpStatus: 429, source: 'attacker', requestId: randomUUID(), headers: { authorization: 'SECRET' }, networkCode: 'SECRET' })).toEqual({ httpStatus: 429 });
  expect(sanitizeDiagnosticEvent({ ...base, outcome: 'failed', failureReason: 'SECRET_UPSTREAM_MESSAGE' })).toEqual({ ...base, outcome: 'failed' });
  expect(sanitizeSafeDiagnosticMetadata({ failureReason: 'completion_usage', rawBody: 'SECRET_UPSTREAM_MESSAGE' })).toEqual({ failureReason: 'completion_usage' });
  expect(sanitizeSafeDiagnosticMetadata({ failureReason: 'stream_format', streamCause: 'error_event' })).toEqual({ failureReason: 'stream_format', streamCause: 'error_event' });
  expect(sanitizeDiagnosticEvent({ ...base, outcome: 'failed', failureReason: 'stream_format', streamCause: 'SECRET_UPSTREAM_MESSAGE' as never })).toEqual({ ...base, outcome: 'failed', failureReason: 'stream_format' });
  for (const invalid of [1e20, Infinity, NaN]) expect(sanitizeDiagnosticEvent({ ...base, retryAfterSeconds: invalid, durationMs: invalid })).toEqual(base);
});

it('persists private bounded history across restart with stable stream identity and exclusive cursors', async () => {
  const path = await directory(), first = await store(path);
  const events = [event(), event(), event()]; events.forEach(value => first.record(value));
  const page = await first.list({ limit: 2 });
  expect(page.events.map(value => value.id)).toEqual(events.slice(0, 2).map(value => value.id));
  expect(page.nextCursor).toBe(String(page.events.at(-1)!.seq));
  expect((await stat(join(path, 'diagnostics.db'))).mode & 0o777).toBe(0o600);
  await first.close();
  const reopened = await store(path), next = await reopened.list({ after: page.nextCursor!, limit: 2 });
  expect(next.events.map(value => value.id)).toEqual([events[2]!.id]); expect(next.streamId).toBe(page.streamId);
  expect((await reopened.list({ after: next.nextCursor! })).nextCursor).toBe(next.nextCursor);
  expect((await reopened.list({ after: next.nextCursor! })).events).toEqual([]);
  await expect(reopened.list({ after: '../secret' })).rejects.toThrow();
  await expect(reopened.list({ limit: 501 })).rejects.toThrow();
});

async function withDatabaseWriter(path: string, holdMs: number, inspect: () => Promise<void>) {
  const program = `import {createClient} from '@libsql/client'; import {pathToFileURL} from 'node:url';
    process.umask(0o077);
    const db=createClient({url:pathToFileURL(process.argv[1]).href});
    const transaction=await db.transaction('write');
    process.send?.('locked');
    await new Promise(resolve=>setTimeout(resolve,Number(process.argv[2])));
    await transaction.rollback();db.close();process.disconnect?.();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, join(path, 'diagnostics.db'), String(holdMs)],
    { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ended = new Promise<void>(resolve => child.once('exit', () => resolve()));
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('message', message => message === 'locked' ? resolve() : reject(new Error('Unexpected fixture state')));
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Writer exited before taking the lock')));
    });
    await inspect();
  } finally { child.kill(); await ended; }
}

it('opens a shared diagnostic stream after a brief writer lock in another process', async () => {
  const path = await directory(), first = await store(path), before = event();
  first.record(before); const saved = await first.list();
  await withDatabaseWriter(path, 250, async () => {
    const second = await store(path);
    expect(second.health()).toMatchObject({ available: true, droppedEvents: 0 });
    const after = event(); second.record(after);
    const rows = await first.list();
    expect(rows.streamId).toBe(saved.streamId);
    expect(rows.events.map(row => row.id)).toEqual([before.id, after.id]);
  });
});

it('fails closed after bounded contention rather than waiting for a long database writer', async () => {
  const path = await directory(); await store(path);
  await withDatabaseWriter(path, 5000, async () => {
    const blocked = await store(path);
    expect(blocked.health()).toMatchObject({ available: false, error: 'storage_unavailable' });
  });
}, 7500);

it('treats URI punctuation in a private directory as filename data', async () => {
  const parent = await directory(), path = join(parent, 'private?mode=shared'), value = await store(path);
  expect(value.health().available).toBe(true); value.record(event()); expect((await value.list()).events).toHaveLength(1);
  expect((await stat(join(path, 'diagnostics.db'))).mode & 0o777).toBe(0o600);
  await expect(stat(join(parent, 'private'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('bounds count and age without resetting the durable sequence', async () => {
  let now = 100000;
  const value = await store(undefined, { maxEvents: 100, maxAgeMs: 60000, now: () => now });
  for (let i = 0; i < 105; i++) value.record(event({ at: now }));
  const page = await value.list({ limit: 500 }); expect(page.events).toHaveLength(100); expect(page.events[0]!.seq).toBe(6);
  now += 60001; value.record(event({ at: now }));
  const latest = await value.list({ limit: 500 }); expect(latest.events).toHaveLength(1); expect(latest.events[0]!.seq).toBe(106);
});

it('retains the failed trace and matching finishes through routine skip churn (incident-trace-fifo-eviction)', async () => {
  const hour = 3_600_000, since = Date.UTC(2026, 10, 24, 5), window = { since, until: since + hour };
  let now = since;
  const value = await store(undefined, { maxEvents: 50, maxAgeMs: 2 * hour, now: () => now });
  const requestId = randomUUID(), at = since + 100;
  const failed = (patch: Partial<DiagnosticEvent>) => event({ requestId, at, outcome: 'failed', ...patch });
  const primary = { attemptId: randomUUID(), source: 'kilo' }, backup = { attemptId: randomUUID(), source: 'numes' };
  const trace = [
    failed({ type: 'request.start', outcome: 'passed' }),
    failed({ type: 'route.skip', outcome: 'skipped' }),
    failed({ type: 'attempt.start', outcome: 'passed', ...primary }),
    failed({ type: 'attempt.failure', ...primary }),
    failed({ ...primary, errorCode: 'timeout' }),
    failed({ type: 'attempt.start', outcome: 'passed', ...backup }),
    failed({ ...backup, failureReason: 'response_empty' }),
    failed({ type: 'request.finish', source: backup.source, errorCode: 'upstream', durationMs: 42 })
  ];
  const cleanFinishes = [event({ at, type: 'attempt.finish' }), event({ at, type: 'request.finish' }),
    event({ at, type: 'transport.finish', source: 'beatapi' })];
  for (const row of [...trace, ...cleanFinishes]) value.record(row);
  await value.flush();
  for (let i = 0; i < 60; i++) value.record(event({ at, type: 'route.skip', outcome: 'skipped' }));
  now = window.until;
  const events = (await value.list({ limit: 500 })).events;
  expect(events).toHaveLength(50);
  expect(events.filter(row => row.type !== 'route.skip').map(row => row.id))
    .toEqual([...trace.filter(row => row.type !== 'route.skip'), ...cleanFinishes].map(row => row.id));
  expect((await value.trace(requestId)).events.map(row => row.id)).toEqual(trace.map(row => row.id));
  expect(buildRecoveryAudit(events, window, await value.metrics(window))).toMatchObject({
    failed: 1, classifiedFailures: 1, terminalFailedMs: 42, countsMatch: true
  });

  for (let i = 0; i < 43; i++) value.record(event({ at, type: 'request.finish' }));
  const pruned = (await value.list({ limit: 500 })).events;
  expect(pruned).toHaveLength(50);
  expect(pruned.some(row => row.id === cleanFinishes[0]!.id)).toBe(false);
  const metrics = await value.metrics(window);
  expect(metrics.coverage.retainedFrom).toBe(since);
  expect(buildRecoveryAudit(pruned, window, metrics)).toMatchObject({ failed: 1, countsMatch: false });
});

it.each(['legacy', 'new'])('protects incomplete, multi-attempt and adapter failure traces in a %s journal', async journal => {
  const path = await directory(), at = Date.now();
  const incomplete = randomUUID(), recovered = randomUUID(), failed = randomUUID(), attemptId = randomUUID();
  const traces = [
    event({ at, requestId: incomplete, type: 'request.start' }),
    event({ at, requestId: incomplete, type: 'request.finish', failureReason: 'length' }),
    event({ at, requestId: recovered, type: 'request.start' }),
    event({ at, requestId: recovered, type: 'attempt.start', attemptId }),
    event({ at, requestId: recovered, type: 'attempt.start', attemptId: randomUUID() }),
    event({ at, requestId: failed, type: 'request.start' }),
    event({ at, requestId: failed, type: 'attempt.failure' })
  ];
  const options = { maxEvents: 10, now: () => at };
  if (journal === 'legacy') {
    const db = createClient({ url: pathToFileURL(join(path, 'diagnostics.db')).href });
    try {
      await db.execute(`CREATE TABLE diagnostic_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        at INTEGER NOT NULL, request_id TEXT NOT NULL, source TEXT, type TEXT NOT NULL, outcome TEXT, data TEXT NOT NULL)`);
      await db.batch(traces.map(row => ({
        sql: 'INSERT INTO diagnostic_events(id,at,request_id,source,type,outcome,data) VALUES(?,?,?,?,?,?,?)',
        args: [row.id, row.at, row.requestId, row.source ?? null, row.type, row.outcome ?? null, JSON.stringify(row)]
      })), 'write');
    } finally { db.close(); }
    await chmod(join(path, 'diagnostics.db'), 0o600);
  } else {
    const first = await store(path, options);
    for (const row of traces) {
      first.record(row);
      await first.flush();
    }
    await first.close();
  }
  const value = await store(path, options);
  const finish = event({ at, requestId: recovered, type: 'request.finish' });
  value.record(finish);
  await value.flush();
  for (let i = 0; i < 20; i++) value.record(event({ at, type: 'request.finish' }));
  const rows = (await value.list()).events;
  expect(rows).toHaveLength(10);
  expect(rows.slice(0, 8).map(row => row.id)).toEqual([...traces, finish].map(row => row.id));
});

it('evicts oldest incident rows when incidents alone fill the cap and expires them by age', async () => {
  let now = Date.now();
  const value = await store(undefined, { maxEvents: 2, maxAgeMs: 60_000, now: () => now });
  const incidents = Array.from({ length: 3 }, () => event({ at: now, type: 'request.finish', outcome: 'failed' }));
  for (const row of incidents) value.record(row);
  value.record(event({ at: now, type: 'route.skip', outcome: 'skipped' }));
  expect((await value.list()).events.map(row => row.id)).toEqual(incidents.slice(1).map(row => row.id));
  now += 60_001;
  const fresh = event({ at: now, type: 'route.skip', outcome: 'skipped' });
  value.record(fresh);
  expect((await value.list()).events.map(row => row.id)).toEqual([fresh.id]);
});

it.each([50, 49])('restores the newest failed trace after a separate flush under pressure from %i older incidents', async olderCount => {
  const at = Date.UTC(2026, 10, 24, 5);
  const window = { since: at, until: at + 3_600_000 };
  let now = at;
  const value = await store(undefined, { maxEvents: 50, now: () => now });
  const older = Array.from({ length: olderCount }, () => event({ at, type: 'request.finish', outcome: 'failed' }));
  for (const row of older) value.record(row);
  await value.flush();

  const requestId = randomUUID(), attemptId = randomUUID();
  const start = event({ at: at + 1, requestId, type: 'request.start' });
  const selection = event({ at: at + 1, requestId, type: 'route.selection' });
  const dispatch = event({ at: at + 2, requestId, attemptId, type: 'attempt.start' });
  const failure = event({ at: at + 3, requestId, attemptId, type: 'attempt.failure', failureReason: 'response_empty' });
  const attemptFinish = event({ at: at + 4, requestId, attemptId, outcome: 'failed' });
  const finish = event({ at: at + 5, requestId, type: 'request.finish', outcome: 'failed', durationMs: 4 });
  for (const row of [start, selection, dispatch]) value.record(row);
  await value.flush();
  expect((await value.trace(requestId)).events.map(row => row.id)).toEqual([start.id, dispatch.id]);
  expect((await value.list()).events).toHaveLength(50);

  for (const row of [failure, attemptFinish, finish]) value.record(row);
  await value.flush();
  const events = (await value.list()).events;
  expect(events).toHaveLength(50);
  expect(events.filter(row => row.requestId === requestId).map(row => row.id))
    .toEqual([start.id, selection.id, dispatch.id, failure.id, attemptFinish.id, finish.id]);
  now = window.until;
  const metrics = await value.metrics(window);
  expect(metrics.buckets.filter(bucket => bucket.dimensions.type === 'request.start' || bucket.dimensions.type === 'attempt.start')
    .map(bucket => bucket.count)).toEqual([1, 1]);
  expect(buildRecoveryAudit(events, window, metrics)).toMatchObject({
    classifiedFailures: 1, terminalFailedMs: 4,
    slowestFailures: [{ requestId, attempts: [{ source: 'kilo', outcome: 'failed' }] }]
  });
});

it.each([false, true])('restores evicted route details under incident pressure only when it needs a second attempt (%s)', async retry => {
  const value = await store(undefined, { maxEvents: 50 });
  const older = Array.from({ length: 50 }, () => event({ type: 'request.finish', outcome: 'failed' }));
  for (const row of older) value.record(row);
  await value.flush();

  const requestId = randomUUID(), attemptId = randomUUID();
  const start = event({ requestId, type: 'request.start' });
  const selection = event({ requestId, type: 'route.selection' });
  const dispatch = event({ requestId, attemptId, type: 'attempt.start' });
  const attemptFinish = event({ requestId, attemptId, outcome: retry ? 'cancelled' : 'passed' });
  for (const row of [start, selection, dispatch, attemptFinish]) value.record(row);
  await value.flush();
  expect((await value.list()).events.map(row => row.id)).toEqual([...older.slice(3), start, dispatch, attemptFinish].map(row => row.id));

  const next = { requestId, attemptId: randomUUID() };
  const fallback = retry ? [event({ ...next, type: 'attempt.start' }), event(next)] : [];
  const finish = event({ requestId, type: 'request.finish' });
  for (const row of [...fallback, finish]) value.record(row);
  const rows = (await value.list()).events;
  expect(rows.map(row => row.id)).toEqual((retry
    ? [...older.slice(7), start, selection, dispatch, attemptFinish, ...fallback, finish]
    : [...older.slice(4), start, dispatch, attemptFinish, finish]).map(row => row.id));
  if (retry) expect(buildRecoveryAudit(rows, { since: finish.at, until: finish.at + 1 })).toMatchObject({ passed: 1, classified: 1 });
});

it('keeps missing usage unknown, counts genuine zero usage, and excludes HTTP events from model attempts', async () => {
  const value = await store();
  value.record(event({ inputTokens: 0, outputTokens: 0 })); value.record(event());
  value.record(event({ type: 'transport.finish', httpStatus: 200, inputTokens: 999999 }));
  const summary = await value.summary();
  expect(summary.attempts).toMatchObject({ total: 2, inputTokens: 0, outputTokens: 0, unknownInput: 1, unknownOutput: 1 });
  expect(summary.providers[0]).toMatchObject({ source: 'kilo', total: 2, unknownInput: 1 });
});

it('correlates failed HTTP attempts, automatic fallback, final delivery and safe diagnostics', async () => {
  const value = await store();
  const fetcher = diagnosticFetch(vi.fn<typeof fetch>(async () => new Response('RAW_SECRET_UPSTREAM_BODY', { status: 429, headers: { 'retry-after': '12', 'set-cookie': 'SECRET' } })), 'limited', 'chat.completions');
  const limited = source('limited', async () => { await fetcher('https://egress.example/v1/grant/SECRET', { method: 'POST', headers: { authorization: 'Bearer SECRET' }, body: 'SECRET_PROMPT_CONTENT' }); throw new SourceError('quota', 'RAW_SECRET_ERROR', 12, 'RAW_SECRET_OUTPUT', { httpStatus: 429, transport: 'http' }); });
  const good = source('good', async () => ({ text: 'SECRET_ANSWER_CONTENT', inputTokens: 150, outputTokens: 12 }));
  const sources = new Sources([limited, good]); sources.setDiagnostics(value);
  const result = await sources.complete(request, new AbortController().signal); expect(result.text).toBe('SECRET_ANSWER_CONTENT');
  const events = (await value.list()).events, requestId = events[0]!.requestId;
  expect(events.every(item => item.requestId === requestId)).toBe(true);
  expect(events.filter(item => item.type === 'attempt.finish').map(item => [item.source, item.outcome])).toEqual([['limited', 'failed'], ['good', 'passed']]);
  expect(events.find(item => item.type === 'transport.finish')).toMatchObject({ httpStatus: 429, retryAfterSeconds: 12, httpMethod: 'POST' });
  expect(events.find(item => item.type === 'request.finish')).toMatchObject({ source: 'good', outcome: 'passed' });
  expect(events.find(item => item.type === 'request.output')).toMatchObject({ source: 'good' });
  expect(JSON.stringify(events)).not.toMatch(/SECRET|Bearer|egress\.example|\/private/);
  expect((await value.summary()).attempts).toMatchObject({ total: 2, succeeded: 1, failed: 1, inputTokens: 150, outputTokens: 12, unknownInput: 1 });
});

it.each([
  ['dispatch', 'dispatch'], ['adapter', 'adapter'], ['local', 'adapter'], ['json', 'response'], ['stream', 'response'],
  ['repeated', 'response'], ['retried', 'dispatch'], ['rotated', 'mixed'], ['conflict', 'mixed'], ['unsafe', 'mixed']
])('tracks how a successful %s attempt got its model label', async (scenario, evidence) => {
  const sink = await store(), model = 'deepseek-v4.1-flash';
  const pool = new Sources([source('good', async (_, signal) => {
    observeAttemptDispatch({ model });
    if (scenario === 'adapter') return { text: 'ok', servedModel: model };
    if (scenario === 'local') observeServedModel(model);
    if (scenario === 'dispatch' || scenario === 'local') return { text: 'ok' };
    if (scenario === 'stream') {
      const data = { model, choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] };
      return readOpenAiStream(new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }), model, signal);
    }
    const selected = (id: string) => selectedReply('good', {
      model: id, choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
    }, request, value => value === id);
    const completion = selected(model);
    if (scenario === 'retried') {
      observeAttemptDispatch({ model });
      return { text: 'ok' };
    }
    if (scenario === 'rotated') {
      observeAttemptDispatch({ model: 'alternative' });
      return selected('alternative');
    }
    if (scenario === 'conflict') selected('alternative');
    if (scenario === 'unsafe') selected('https://private.example');
    if (scenario === 'repeated') selected(model);
    return completion;
  })]);
  pool.setDiagnostics(sink);
  try {
    expect((await pool.complete(request, new AbortController().signal)).text).toBe('ok');
    const events = (await sink.list()).events;
    expect(events.find(e => e.type === 'attempt.finish')).toMatchObject({
      outcome: 'passed', model: scenario === 'rotated' ? 'alternative' : model, modelEvidence: evidence
    });
    expect(events.filter(e => e.modelEvidence)).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain('private.example');
  } finally { await pool.close(); }
});

it('limits model evidence to a labelled successful attempt and the defined categories', () => {
  const base = event({ model: 'deepseek-v4.1-flash' });
  expect(sanitizeDiagnosticEvent({ ...base, modelEvidence: 'response' })).toMatchObject({ modelEvidence: 'response' });
  for (const patch of [{ modelEvidence: 'SECRET' }, { type: 'request.finish' }, { outcome: 'failed' }, { model: 'private label' }]) {
    expect(sanitizeDiagnosticEvent({ ...base, modelEvidence: 'response', ...patch })).not.toHaveProperty('modelEvidence');
  }
});

it('keeps concurrent requests in independent contexts', async () => {
  const value = await store(), resolve: ((value: Completion) => void)[] = [];
  const sources = new Sources([source('good', async () => new Promise(done => resolve.push(done)))]); sources.setDiagnostics(value);
  const ids = [randomUUID(), randomUUID()];
  const requests = ids.map(requestId => withDiagnosticContext({ requestId, kind: 'user' }, () => sources.complete(request, new AbortController().signal)));
  await vi.waitFor(() => expect(resolve).toHaveLength(2)); resolve[1]!({ text: 'second' }); resolve[0]!({ text: 'first' }); await Promise.all(requests);
  for (const id of ids) {
    const events = (await value.trace(id)).events; expect(events).toHaveLength(6); expect(new Set(events.map(row => row.requestId))).toEqual(new Set([id]));
    const attempts = events.filter(row => row.attemptId); expect(new Set(attempts.map(row => row.attemptId)).size).toBe(1);
  }
});

it('records known eligibility, replayable failure, backup dispatch and accepted output in order', async () => {
  const value = await store();
  const primary = source('kilo', async () => {
    const metadata = { failureReason: 'response_empty', httpStatus: 200 } as const;
    recordAttemptFailure('kilo', metadata, true);
    throw new SourceError('upstream', 'PRIVATE', undefined, undefined, metadata);
  });
  const backup = source('livekit');
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => [primary.id, backup.id].includes(a.id)).map(a => ({ ...a, fit: 'possible' as const })) });
  const pool = new Sources([primary, backup], { registry: () => registry, random: () => 0 });
  pool.setDiagnostics(value);
  try {
    // Seed successful availability evidence for both routes before dispatch.
    await pool.available(primary);
    await pool.available(backup);
    primary.supportsFunctionTools = backup.supportsFunctionTools = true;
    await pool.complete({ ...request, tools: [{ type: 'function', function: { name: 'read', parameters: {} } }], cwd: await directory() }, AbortSignal.timeout(5000));
    const { events } = await value.list();
    const details = events.filter(e => ['route.eligible', 'attempt.start', 'attempt.failure', 'request.output'].includes(e.type));
    expect(details.map(e => [e.type, e.source])).toEqual([
      ['route.eligible', 'kilo'], ['route.eligible', 'livekit'],
      ['attempt.start', 'kilo'], ['attempt.failure', 'kilo'],
      ['attempt.start', 'livekit'], ['request.output', 'livekit']
    ]);
    expect(events.filter(e => e.type === 'attempt.finish').map(e => e.codingToolTurn)).toEqual([true, true]);
    expect(details[3]).toMatchObject({ attemptId: details[2]!.attemptId, replaySafe: true, failureReason: 'response_empty' });
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  } finally { await pool.close(); }
});

it('records the replay guard and leaves the backup idle after an unsafe failure', async () => {
  const value = await store();
  const first = source('opencode', async () => { throw preventReplay(new Error('PRIVATE'), 'Native work failed'); });
  const backup = source('livekit'), pool = new Sources([first, backup]);
  pool.setDiagnostics(value);
  try {
    await expect(pool.complete(request, AbortSignal.timeout(5000))).rejects.toMatchObject({ replay: 'unsafe' });
    const { events } = await value.list();
    expect(events.find(e => e.type === 'attempt.failure')).toMatchObject({ replaySafe: false, source: 'opencode' });
    expect(backup.complete).not.toHaveBeenCalled();
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  } finally { await pool.close(); }
});

it.each([false, true])('timestamps a backup probe during the primary attempt when allowed (setup pending: %s)', async pending => {
  const startedAt = Date.now();
  let now = startedAt;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const value = await store();
  const primaryStarted = Promise.withResolvers<void>();
  const failPrimary = Promise.withResolvers<void>();
  const admitBackup = Promise.withResolvers<boolean>();
  const primary = source('kilo', async () => {
    primaryStarted.resolve();
    await failPrimary.promise;
    throw new SourceError('upstream', 'provider rejected the response');
  });
  const backup = { ...source('livekit'), available: vi.fn(() => admitBackup.promise) };
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => [primary.id, backup.id].includes(a.id)).map(a => ({ ...a, fit: 'possible' as const })) });
  const pool = new Sources([primary, backup], { registry: () => registry, random: () => 0 });
  pool.setDiagnostics(value);
  await pool.available(primary);
  const requestId = randomUUID(), cwd = await directory();
  const completion = withDiagnosticContext({ requestId, kind: 'user', actor: 'client' },
    () => pool.complete({ ...request, cwd }, AbortSignal.timeout(5000)));
  const eligibility = async () => (await value.trace(requestId)).events.filter(e => e.type === 'route.eligible' && e.source === backup.id);
  try {
    await Promise.race([primaryStarted.promise, completion]);
    expect(backup.available).toHaveBeenCalledOnce();
    if (pending) pool.pending.add(backup.id);
    now = startedAt + 1000;
    admitBackup.resolve(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(await eligibility()).toEqual(pending ? [] : [expect.objectContaining({ at: now, actor: 'client' })]);
    expect(backup.complete).not.toHaveBeenCalled();
    now = startedAt + 2000;
    pool.pending.delete(backup.id);
    failPrimary.resolve();
    await expect(completion).resolves.toMatchObject({ text: 'SECRET_ANSWER_CONTENT' });
    expect(await eligibility()).toEqual([expect.objectContaining({ at: pending ? now : startedAt + 1000, actor: 'client' })]);
  } finally {
    admitBackup.resolve(false);
    failPrimary.resolve();
    await completion.catch(() => {});
    await pool.close();
  }
});

it('identifies maintenance and setup verification separately from user traffic', async () => {
  const value = await store(), sources = new Sources([source('good')]); sources.setDiagnostics(value);
  expect((await sources.check('good', new AbortController().signal)).outcome).toBe('passed');
  sources.pending.add('good'); sources.verifying.add('good');
  await sources.complete({ ...request, model: 'good' }, new AbortController().signal);
  const events = (await value.list()).events;
  expect(events.filter(row => row.type === 'attempt.finish').map(row => row.kind)).toEqual(['maintenance', 'setup']);
});

it('does not let persistence failure affect user completion or expose private files', async () => {
  const path = await directory(); await chmod(path, 0o755); const value = await store(path);
  expect(value.health()).toMatchObject({ available: false, error: 'storage_unavailable' });
  const sources = new Sources([source('good')]); sources.setDiagnostics(value);
  await expect(sources.complete(request, new AbortController().signal)).resolves.toMatchObject({ text: 'SECRET_ANSWER_CONTENT' });
  expect(value.health().droppedEvents).toBeGreaterThan(0);
  await expect(stat(join(path, 'diagnostics.db'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects symlinked storage parents and SQLite sidecars before opening files', async () => {
  const path = await directory(), linkParent = await directory(); await symlink(path, join(linkParent, 'linked'));
  expect((await store(join(linkParent, 'linked'))).health()).toMatchObject({ available: false });
  const target = join(path, 'unrelated'); await writeFile(target, 'PRIVATE', { mode: 0o600 });
  await symlink(target, join(path, 'diagnostics.db-wal'));
  expect((await store(path)).health()).toMatchObject({ available: false });
  expect((await stat(target)).size).toBe(7);
});

it('preserves fetch results and network errors when diagnostics recording faults', async () => {
  const value = await store(); vi.spyOn(value, 'record').mockImplementation(() => { throw new Error('storage failed'); });
  const response = new Response('PRIVATE_RESULT');
  const fetcher = diagnosticFetch(async () => response, 'kilo', 'models');
  await expect(withDiagnosticContext({ requestId: randomUUID(), kind: 'user', sink: value }, () => fetcher('https://example.test/SECRET'))).resolves.toBe(response);
  const failure = Object.assign(new Error('PRIVATE_NETWORK_ERROR'), { cause: { code: 'ECONNREFUSED' } });
  const failed = diagnosticFetch(async () => { throw failure; }, 'kilo', 'models');
  await expect(withDiagnosticContext({ requestId: randomUUID(), kind: 'user', sink: value }, () => failed('https://example.test/SECRET'))).rejects.toBe(failure);
});

it('records safe network classification without raw cause payloads', async () => {
  const value = await store(), error = Object.assign(new Error('SECRET_ERROR'), { cause: { code: 'ENOTFOUND', message: 'SECRET_HOST' } });
  const fetcher = diagnosticFetch(async () => { throw error; }, 'kilo', 'models');
  await expect(withDiagnosticContext({ requestId: randomUUID(), kind: 'user', sink: value }, () => fetcher('https://SECRET_HOST'))).rejects.toBe(error);
  const events = (await value.list()).events; expect(events[0]).toMatchObject({ type: 'transport.finish', networkCode: 'ENOTFOUND', errorCode: 'upstream' });
  expect(JSON.stringify(events)).not.toMatch(/SECRET/);
});

it('exposes cached diagnostics through protected loopback routes without new provider calls', async () => {
  const directoryPath = await directory(), value = await store(directoryPath), provider = source('good'), sources = new Sources([provider]); sources.setDiagnostics(value);
  const app = createLocalApp(sources);
  for (const path of ['/v1/diagnostics/events', '/v1/diagnostics/summary']) {
    const response = await app.request('http://127.0.0.1:8788' + path); expect(response.status).toBe(200); expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await app.request('http://attacker.invalid:8788' + path)).status).toBe(403);
    expect((await app.request('http://127.0.0.1:8788' + path, { headers: { origin: 'https://attacker.invalid' } })).status).toBe(403);
  }
  expect(provider.available).not.toHaveBeenCalled(); expect(provider.complete).not.toHaveBeenCalled();
  expect((await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=99999')).status).toBe(400);
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'good', cwd: '/tmp', messages: [{ role: 'user', content: 'hello' }], stream: false }) });
  expect(response.status).toBe(200); const id = response.headers.get('x-grunt-request-id'); expect(id).toMatch(/^[a-f0-9-]{36}$/);
  const trace = await app.request('http://127.0.0.1:8788/v1/diagnostics/traces/' + id);
  expect((await trace.json()).events).toContainEqual(expect.objectContaining({ type: 'request.first_text', outputDelivery: 'json' }));
  const legacy = await app.request('http://127.0.0.1:8788/v1/diagnostics/events');
  expect((await legacy.json()).events.map((e: DiagnosticEvent) => e.type)).not.toContain('request.output');
  const detailed = await app.request('http://127.0.0.1:8788/v1/diagnostics/events?details=1');
  expect((await detailed.json()).events.map((e: DiagnosticEvent) => e.type)).toContain('request.output');
  expect((await value.summary()).requests).toMatchObject({ total: 1, succeeded: 1 });
  const db = createClient({ url: pathToFileURL(join(directoryPath, 'diagnostics.db')).href });
  try { await db.execute('DROP TABLE diagnostic_events'); } finally { db.close(); }
  for (const path of ['events', 'summary', 'traces/' + id]) {
    const failure = await app.request('http://127.0.0.1:8788/v1/diagnostics/' + path);
    expect.soft(failure.status, path).toBe(503);
    expect.soft(await failure.json()).toEqual({ error: 'Diagnostics unavailable' });
  }
  expect((await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=99999')).status).toBe(400);
});

it('retains attempts and counts the UTF-8 payload of a streamed tool-only reply at the journal cap', async () => {
  const maxEvents = 50, value = await store(undefined, { maxEvents });
  for (let i = 0; i < maxEvents; i++) value.record(event({ kind: 'maintenance', outcome: 'failed' }));
  await value.flush();

  const call = { id: 'call_read', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"café.txt"}' } };
  const provider = source('good', async () => {
    // Flush the start before the finish, as happens during a real provider call.
    await value.flush();
    return { text: '', calls: [call], finishReason: 'tool_calls' };
  });
  provider.supportsFunctionTools = true;
  const sources = new Sources([provider]);
  sources.setDiagnostics(value);
  const app = createLocalApp(sources);
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-grunt-session-id': 'stream-test' },
    body: JSON.stringify({
      model: 'grunt', cwd: '/tmp', messages: [{ role: 'user', content: 'Read the file.' }], stream: true,
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
    })
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).toContain('data: [DONE]');
  const chunks = body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  const streamedCall = chunks.flatMap(chunk => chunk.choices[0].delta.tool_calls ?? [])[0].function;
  expect(streamedCall).toEqual(call.function);
  const responseBytes = Buffer.byteLength(streamedCall.name) + Buffer.byteLength(streamedCall.arguments);
  const requestId = response.headers.get('X-Grunt-Request-Id')!;
  const { events } = await value.trace(requestId);
  const lifecycle = events.filter(row => ['request.start', 'attempt.start', 'attempt.finish', 'request.finish'].includes(row.type));
  expect(lifecycle).toMatchObject([
    { type: 'request.start' },
    { type: 'attempt.start', source: 'good' },
    { type: 'attempt.finish', source: 'good', outcome: 'passed', responseBytes },
    { type: 'request.finish', source: 'good', outcome: 'passed', httpStatus: 200, responseBytes }
  ]);
  expect(lifecycle[1]!.attemptId).toBeTruthy();
  expect(lifecycle[2]!.attemptId).toBe(lifecycle[1]!.attemptId);
  expect((await value.list()).events).toHaveLength(maxEvents);
});

it('records malformed JSON, rejected content types and local housekeeping with actual final HTTP status', async () => {
  const value = await store(), provider = source('good'), sources = new Sources([provider]); sources.setDiagnostics(value); const app = createLocalApp(sources);
  const cases = [
    { body: 'SECRET_MALFORMED_JSON', contentType: 'application/json', status: 400 },
    { body: 'SECRET_BAD_CONTENT_TYPE', contentType: 'text/plain', status: 415 },
    { body: JSON.stringify({ model: 'grunt', cwd: '/tmp', messages: [{ role: 'system', content: 'Warm-up probe' }, { role: 'user', content: 'SECRET_HOUSEKEEPING' }] }), contentType: 'application/json', status: 200 }
  ];
  for (const item of cases) {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': item.contentType }, body: item.body });
    expect(response.status).toBe(item.status); const requestId = response.headers.get('X-Grunt-Request-Id'); expect(requestId).toMatch(/^[a-f0-9-]{36}$/);
    const trace = await value.trace(requestId!); expect(trace.events.map(row => row.type)).toEqual(['request.start', 'request.finish']);
    expect(trace.events[0]?.requestComposition !== undefined).toBe(item.status === 200);
    expect(trace.events[1]).toMatchObject({ httpStatus: item.status, outcome: item.status === 200 ? 'passed' : 'failed', usableOutputObserved: false });
    if (item.status === 200) expect(trace.events[1]).toMatchObject({ reason: 'local' });
    expect(JSON.stringify(trace)).not.toMatch(/SECRET/);
  }
  expect(provider.available).not.toHaveBeenCalled(); expect(provider.complete).not.toHaveBeenCalled();
  expect((await value.summary()).requests).toMatchObject({ total: 3, succeeded: 1, failed: 2 });
  expect((await value.summary()).attempts.total).toBe(0);
});

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const system = { role: 'system', content: 'SECRET système' };
const developer = { role: 'developer', content: 'SECRET instructions' };
const user = { role: 'user', content: 'SECRET 你好' };
const call = { id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"query":"café"}' } };
const assistant = { role: 'assistant', content: null, tool_calls: [call] };
const tool = { role: 'tool', content: 'SECRET résumé', tool_call_id: call.id };
const chatTools = [{ type: 'function', function: { name: 'lookup', description: 'SECRET café', parameters: { type: 'object' } } }];
const messagesSystem = [{ type: 'text', text: system.content, cache_control: { type: 'ephemeral' } }];
const messagesUser = { role: 'user', content: [{ type: 'text', text: user.content }] };
const messagesResult = { type: 'tool_result', tool_use_id: call.id, content: tool.content };
const messagesAssistant = { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: 'lookup', input: { query: 'café' } }] };
const responsesCall = { type: 'function_call', name: 'lookup', call_id: call.id, arguments: call.function.arguments };
const responsesResult = { type: 'function_call_output', call_id: call.id, output: tool.content };
const responsesTools = [{ type: 'namespace', name: 'test', tools: [{ type: 'function', name: 'lookup' }, { type: 'function', name: 'other' }] }];
const responsesOther = { type: 'item_reference', id: 'SECRET_reference' };

it.each([
  {
    path: 'chat/completions', body: { messages: [system, developer, user, assistant, tool], tools: chatTools },
    composition: { systemBytes: jsonBytes(system) + jsonBytes(developer), userBytes: jsonBytes(user), assistantBytes: jsonBytes(assistant), toolResultBytes: jsonBytes(tool), otherMessageBytes: 0, toolDefinitionBytes: jsonBytes(chatTools), toolCount: 1 }
  }, {
    path: 'messages', body: { system: messagesSystem, messages: [messagesAssistant, { ...messagesUser, content: [messagesResult, ...messagesUser.content] }] },
    composition: { systemBytes: jsonBytes(messagesSystem), userBytes: jsonBytes(messagesUser), assistantBytes: jsonBytes(messagesAssistant), toolResultBytes: jsonBytes(messagesResult), otherMessageBytes: 0, toolDefinitionBytes: 0, toolCount: 0 }
  }, {
    path: 'responses', body: { instructions: system.content, input: [developer, user, responsesCall, responsesResult, responsesOther], tools: responsesTools },
    composition: { systemBytes: jsonBytes(system.content) + jsonBytes(developer), userBytes: jsonBytes(user), assistantBytes: jsonBytes(responsesCall), toolResultBytes: jsonBytes(responsesResult), otherMessageBytes: jsonBytes(responsesOther), toolDefinitionBytes: jsonBytes(responsesTools), toolCount: 2 }
  }, {
    path: 'responses', body: { input: user.content },
    composition: { systemBytes: 0, userBytes: jsonBytes(user.content), assistantBytes: 0, toolResultBytes: 0, otherMessageBytes: 0, toolDefinitionBytes: 0, toolCount: 0 }
  }
])('records only UTF-8 composition counts at request.start for $path', async ({ path, body, composition }) => {
  const value = await store(), provider = source('good', async () => {
    const { events } = await value.list();
    expect(events.find(row => row.type === 'request.start')).toMatchObject({ requestComposition: composition });
    return { text: 'ok' };
  });
  provider.supportsFunctionTools = true;
  const sources = new Sources([provider]); sources.setDiagnostics(value);
  const response = await createLocalApp(sources).request(`http://127.0.0.1:8788/v1/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-grunt-caller': 'pi' },
    body: JSON.stringify({ model: 'grunt', cwd: '/tmp', ...body }, null, 2)
  });
  expect(response.status).toBe(200);
  expect(provider.complete).toHaveBeenCalledOnce();
  const { events } = await value.trace(response.headers.get('X-Grunt-Request-Id')!);
  const starts = events.filter(row => row.type === 'request.start');
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ caller: 'pi', requestComposition: composition });
  expect(JSON.stringify(events)).not.toContain('SECRET');
  const forged = { ...starts[0], requestComposition: { ...composition, extra: 'SECRET' } };
  expect(sanitizeDiagnosticEvent(forged)).toEqual(starts[0]);
  expect(sanitizeDiagnosticEvent({ ...forged, requestComposition: { ...composition, toolCount: -1 } })?.requestComposition).toBeUndefined();
});

it('keeps upstream HTTP failure distinct from final API failure and rejects metadata envelope overrides', async () => {
  const value = await store();
  const error = new SourceError('refused', 'SECRET_PROVIDER_ERROR', undefined, undefined, { httpStatus: 403, transport: 'http' });
  Object.assign(error.diagnostics!, { requestId: randomUUID(), source: 'attacker', kind: 'maintenance', inputTokens: 9999999 });
  const provider = source('good', async () => { throw error; }), sources = new Sources([provider]); sources.setDiagnostics(value); const app = createLocalApp(sources);
  const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'good', cwd: '/tmp', messages: [{ role: 'user', content: 'hello' }] }) });
  expect(response.status).toBe(424);
  const events = (await value.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
  expect(events.find(row => row.type === 'attempt.finish')).toMatchObject({ source: 'good', httpStatus: 403, kind: 'user', errorCode: 'refused' });
  expect(events.find(row => row.type === 'attempt.finish')).not.toHaveProperty('inputTokens');
  expect(events.at(-1)).toMatchObject({ type: 'request.finish', httpStatus: 424, errorCode: 'refused' });
  expect(JSON.stringify(events)).not.toMatch(/SECRET|attacker/);
  expect((await value.summary()).requests).toMatchObject({ total: 1, failed: 1 });
});

it('distinguishes overlapping Claude tasks and missing directories from provider failures before dispatch', async () => {
  const value = await store(), cwd = await directory();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const provider = source('kilo', async () => { await pending; return { text: 'answer' }; });
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => a.id === provider.id) });
  const sources = new Sources([provider], { registry: () => registry });
  const recover = vi.fn();
  sources.setRecovery(recover);
  sources.setDiagnostics(value);
  const app = createLocalApp(sources);
  const post = (directory: string) => app.request('http://127.0.0.1:8788/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'SECRET_SESSION' },
    body: JSON.stringify({ model: 'grunt', cwd: directory, messages: request.messages, stream: true })
  });
  const first = post(cwd);
  try {
    await vi.waitFor(() => expect(provider.complete).toHaveBeenCalledOnce());
    const busy = await post(cwd);
    expect(busy.status).toBe(429);
    expect(busy.headers.get('Retry-After')).toBe('1');
    expect(await busy.json()).toMatchObject({ error: { code: 'task_busy', retry: { retryable: true, reason: 'task_busy', retry_after_ms: 1000 } } });
    const missing = await post(join(cwd, 'SECRET_MISSING'));
    expect(missing.status).toBe(400);
    expect(await missing.text()).not.toContain('SECRET');
    for (const [response, failureReason] of [[busy, 'task_busy'], [missing, 'request_cwd']] as const) {
      const events = (await value.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
      expect(events.some(row => row.type === 'attempt.start')).toBe(false);
      expect(events.at(-1)).toMatchObject({ type: 'request.finish', failureReason });
      expect(JSON.stringify(events)).not.toContain('SECRET');
    }
    expect(recover).not.toHaveBeenCalled();
    expect(provider.complete).toHaveBeenCalledOnce();
    release();
    expect((await first).status).toBe(200);
    expect((await post(cwd)).status).toBe(200);
  } finally { release(); await first; await sources.close(); }
});

it.each(['local_pacing', 'local_busy'] as const)('records Grunt %s in the request log apart from provider quota', async failureReason => {
  const value = await store();
  const provider = source('paced', async () => { throw new SourceError('quota', 'local wait', 7, undefined, { failureReason }); });
  const sources = new Sources([provider]); sources.setDiagnostics(value);
  const response = await createLocalApp(sources).request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'paced', cwd: '/tmp', messages: [{ role: 'user', content: 'hello' }] }) });
  expect(response.status).toBe(429); expect(response.headers.get('Retry-After')).toBe('7');
  const events = (await value.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
  expect(events.find(row => row.type === 'attempt.finish')).toMatchObject({ source: 'paced', errorCode: 'quota', failureReason, retryAfterSeconds: 7 });
  expect(sources.status().sources.find(row => row.id === 'paced')?.detail).toContain('not provider quota');
  const observed = await (await createLocalApp(sources).request('http://127.0.0.1:8788/v1/observe')).text();
  expect(observed).toContain('not provider quota'); expect(observed).not.toContain('Provider quota or rate limit was reached');
});

it.each(['local_pacing', 'local_busy'] as const)('falls back past a route whose availability check reports Grunt %s, and says so', async failureReason => {
  const value = await store();
  const paced: Source = { id: 'kilo', available: vi.fn(async () => {
    observeAvailabilityFailure(new SourceError('quota', 'local wait', 30, undefined, { failureReason }));
    return false;
  }), complete: vi.fn(async () => ({ text: 'must not answer' })) };
  const good = source('livekit', async () => ({ text: 'answered' }));
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => [paced.id, good.id].includes(a.id)).map(a => ({ ...a, fit: 'possible' as const })) });
  const sources = new Sources([paced, good], { registry: () => registry, random: () => 0 }); sources.setDiagnostics(value);
  const app = createLocalApp(sources);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'grunt', cwd: await directory(), messages: [{ role: 'user', content: 'hello' }] }) });
    expect(response.status).toBe(200); expect(response.headers.get('x-grunt-source')).toBe('livekit');
    expect(paced.complete).not.toHaveBeenCalled();
    const events = (await value.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
    expect(events.find(row => row.type === 'route.skip' && row.source === 'kilo')).toMatchObject({ failureReason });
    expect(sources.status().sources.find(row => row.id === 'kilo')).toMatchObject({ routable: false, detail: expect.stringContaining('not provider quota') });
  } finally { await sources.close(); }
});

it.each([
  ['local_pacing', false, 7, false], ['local_busy', false, 7, false], ['local_pacing', true, 7, false],
  ['local_busy', true, 7, false], ['local_pacing', true, 90, false], ['local_busy', false, 7, true]
] as const)('answers a route held by Grunt %s (function tools required: %s, wait %ss, retired neighbor: %s) with its own wait, not quota or missing setup', async (failureReason, tools, wait, withRetired) => {
  const value = await store();
  const paced: Source = { id: 'kilo', supportsFunctionTools: true, available: vi.fn(async () => {
    observeAvailabilityFailure(new SourceError('quota', 'local wait', wait, undefined, { failureReason }));
    return false;
  }), complete: vi.fn(async () => ({ text: 'must not answer' })) };
  const registry = admitListed({ ...legacyKiloRegistry, adapters: legacyKiloRegistry.adapters.filter(a => a.id === paced.id).map(a => ({ ...a, fit: 'possible' as const })) });
  const routes = [paced];
  if (withRetired) {
    const retired = legacyKiloRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
    registry.adapters.push({ ...retired, status: 'inactive' });
    routes.push(source(retired.id));
  }
  const sources = new Sources(routes, { registry: () => registry, random: () => 0 }); sources.setDiagnostics(value);
  const app = createLocalApp(sources);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'grunt', cwd: await directory(), messages: [{ role: 'user', content: 'hello' }],
      ...(tools ? { tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }], tool_choice: 'required' } : {}) }) });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThanOrEqual(wait - 1); expect(Number(response.headers.get('Retry-After'))).toBeLessThanOrEqual(wait);
    const body = await response.json();
    expect(body.error.message).toContain('not provider quota'); expect(body.error.message).not.toMatch(/unconfigured|finish setup|quota resets/);
    expect(paced.complete).not.toHaveBeenCalled();
    const events = (await value.trace(response.headers.get('X-Grunt-Request-Id')!)).events;
    expect(events.find(row => row.type === 'route.skip' && row.source === 'kilo')).toMatchObject({ failureReason });
    expect(events.at(-1)).toMatchObject({ type: 'request.finish', httpStatus: 429, errorCode: 'quota', failureReason });
    const observed = await (await app.request('http://127.0.0.1:8788/v1/observe')).text();
    expect(observed).toContain('not provider quota'); expect(observed).not.toContain('Provider quota or rate limit was reached');
  } finally { await sources.close(); }
});

it('names Grunt pacing in the daemon log instead of quota', async () => {
  const paced = source('paced', async () => { throw new SourceError('quota', 'local wait', 7, undefined, { failureReason: 'local_pacing' }); });
  const sources = new Sources([paced]);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(sources.complete({ model: 'paced', cwd: '/tmp', messages: [{ role: 'user', content: 'hello' }], tools: [], stream: false }, AbortSignal.timeout(2000))).rejects.toMatchObject({ code: 'quota', retryAfter: 7 });
    expect(logged.mock.calls.flat().join('\n')).toContain('failed (local_pacing)');
    expect(logged.mock.calls.flat().join('\n')).not.toContain('failed (quota)');
  } finally { logged.mockRestore(); await sources.close(); }
});

it('allowlists actor identities without guessing legacy or accepting secret-bearing worker IDs', () => {
  const base = event(), workerId = randomUUID();
  expect(sanitizeDiagnosticEvent({ ...base, actor: 'worker', workerId })).toEqual({ ...base, actor: 'worker', workerId });
  expect(sanitizeDiagnosticEvent({ ...base, actor: 'client', workerId })).toEqual({ ...base, actor: 'client' });
  expect(sanitizeDiagnosticEvent({ ...base, workerId })).toEqual(base);
  expect(sanitizeDiagnosticEvent({ ...base, actor: 'main', workerId })).toEqual(base);
  for (const workerId of ['SECRET', '/private/project', 'https://secret.example', 'sk-abcdefghijklmnopqrstuvwxyz']) {
    expect(sanitizeDiagnosticEvent({ ...base, actor: 'worker', workerId })).toEqual({ ...base, actor: 'worker' });
  }
});

it('persists only matching request attribution and does not leak it to unrelated queued writes', async () => {
  const path = await directory(), value = await store(path), workerId = randomUUID(), requestId = randomUUID();
  const matching = event({ requestId }), unrelated = event(), client = event({ actor: 'worker', workerId });
  withDiagnosticContext({ requestId, kind: 'user', actor: 'worker', workerId }, () => {
    value.record(matching); value.record(unrelated);
  });
  withDiagnosticContext({ requestId: client.requestId, kind: 'user', actor: 'client' }, () => value.record(client));
  await value.close();
  const rows = (await (await store(path)).list()).events;
  expect(rows[0]).toMatchObject({ id: matching.id, actor: 'worker', workerId });
  expect(rows[1]).not.toHaveProperty('actor'); expect(rows[1]).not.toHaveProperty('workerId');
  expect(rows[2]).toMatchObject({ id: client.id, actor: 'client' }); expect(rows[2]).not.toHaveProperty('workerId');
});

it('returns the currently configured adapters to the audit after a registry refresh', async () => {
  const value = await store(), pool = new Sources([source('kilo')]);
  const adapter = { ...legacyKiloRegistry.adapters[0]!, id: 'live-only' };
  let registry = admitListed({ ...legacyKiloRegistry, adapters: [adapter] });
  pool.setChainRegistry(() => registry);
  pool.setDiagnostics(value);
  const app = createLocalApp(pool);
  try {
    for (const id of ['live-only', 'live-next'] as const) {
      registry = { ...registry, adapters: [{ ...adapter, id }] };
      const response = await app.request('http://127.0.0.1:8788/v1/diagnostics/metrics');
      expect(response.status).toBe(200);
      expect((await response.json()).adapters).toEqual([expect.objectContaining({ id })]);
    }
  } finally { await pool.close(); }
});

it('excludes skipped request.finish events from summary request totals', async () => {
  const value = await store(), sources = new Sources([source('good')]);
  sources.setDiagnostics(value);
  expect((await sources.check('missing', new AbortController().signal)).outcome).toBe('deferred');
  value.record(event({ type: 'request.finish', kind: 'user', outcome: 'passed' }));
  value.record(event({ type: 'request.finish', kind: 'user', outcome: 'failed' }));
  value.record(event({ type: 'request.finish', kind: 'user', outcome: 'cancelled' }));
  value.record(event({ type: 'request.finish', kind: 'maintenance', outcome: 'skipped' }));
  expect((await value.summary()).requests).toEqual({ total: 3, succeeded: 1, failed: 1, cancelled: 1 });
});

it('excludes an adapter that receives a required choice but does not convey it', async () => {
  const value = await store(), provider = source('kilo');
  provider.supportsFunctionTools = true;
  const pool = new Sources([provider]);
  pool.setDiagnostics(value);
  const app = createLocalApp(pool);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        model: 'kilo', cwd: '/tmp', messages: [{ role: 'user', content: 'work' }],
        tools: [{ type: 'function', function: { name: 'read', parameters: {} } }], tool_choice: 'required'
      }) });
    expect(response.status).toBe(503);
    const trace = await value.trace(response.headers.get('x-grunt-request-id')!);
    const finish = trace.events.find(e => e.type === 'attempt.finish');
    expect(finish?.codingToolTurn).toBe(true);
    expect(finish?.dispatchedToolCallPassed).toBeUndefined();
  } finally { await pool.close(); }
});

it('backfills partially metered and multi-late attempts once per response and exposes corrections to the eval cursor', async () => {
  const value = await store();
  const { diagnosticTotals } = await import('../eval/diagnostics.mjs') as {
    diagnosticTotals: (callers: string[], since: number) => { read(event: unknown): void; get(caller: string): Record<string, unknown> };
  };
  const liveEval = diagnosticTotals(['eval-backfill'], 0);
  let cursor = '0';
  const drainCursor = async (totals: { read(event: unknown): void }, after: string) => {
    const page = await value.list({ after, limit: 500 });
    for (const ev of page.events) totals.read(ev);
    return page.nextCursor ?? after;
  };

  // Attempt 1: partially metered (90/9), then receives late response (125/13) + duplicate (125/13).
  const req1 = randomUUID(), att1 = randomUUID();
  value.record(event({ requestId: req1, type: 'request.start', caller: 'eval-backfill' }));
  value.record(event({ requestId: req1, attemptId: att1, type: 'attempt.start', source: 'opencode' }));
  value.record(event({ requestId: req1, attemptId: att1, type: 'attempt.finish', source: 'opencode', outcome: 'passed', inputTokens: 90, outputTokens: 9, cachedInputTokens: 20, reasoningTokens: 2 }));
  value.record(event({ requestId: req1, type: 'request.finish', source: 'opencode', outcome: 'passed' }));

  // Attempt 2: initially unmetered, then receives two distinct late responses (90/9 and 125/13) + duplicate of first.
  const req2 = randomUUID(), att2 = randomUUID();
  value.record(event({ requestId: req2, type: 'request.start', caller: 'eval-backfill' }));
  value.record(event({ requestId: req2, attemptId: att2, type: 'attempt.start', source: 'opencode' }));
  value.record(event({ requestId: req2, attemptId: att2, type: 'attempt.finish', source: 'opencode', outcome: 'passed' }));
  value.record(event({ requestId: req2, type: 'request.finish', source: 'opencode', outcome: 'passed' }));

  cursor = await drainCursor(liveEval, cursor);
  expect(liveEval.get('eval-backfill')).toMatchObject({ attempts: 2, metered: 1, inputTokens: 90, outputTokens: 9 });

  value.recordAttemptUsage(req1, att1, { inputTokens: 125, outputTokens: 13, cachedInputTokens: 30, reasoningTokens: 3 }, 'resp-1b');
  value.recordAttemptUsage(req1, att1, { inputTokens: 125, outputTokens: 13, cachedInputTokens: 30, reasoningTokens: 3 }, 'resp-1b');
  value.recordAttemptUsage(req2, att2, { inputTokens: 90, outputTokens: 9 }, 'resp-2a');
  value.recordAttemptUsage(req2, att2, { inputTokens: 125, outputTokens: 13 }, 'resp-2b');
  value.recordAttemptUsage(req2, att2, { inputTokens: 90, outputTokens: 9 }, 'resp-2a');
  await value.flush();

  await drainCursor(liveEval, cursor);
  expect(liveEval.get('eval-backfill')).toMatchObject({ attempts: 2, metered: 2, inputTokens: 430, outputTokens: 44 });

  const freshEval = diagnosticTotals(['eval-backfill'], 0);
  await drainCursor(freshEval, '0');
  expect(freshEval.get('eval-backfill')).toMatchObject({ attempts: 2, metered: 2, inputTokens: 430, outputTokens: 44 });

  const finishes = (await value.list({ limit: 50 })).events.filter(e => e.type === 'attempt.finish');
  expect(finishes).toEqual([
    expect.objectContaining({ attemptId: att1, inputTokens: 215, outputTokens: 22, cachedInputTokens: 50, reasoningTokens: 5 }),
    expect.objectContaining({ attemptId: att2, inputTokens: 215, outputTokens: 22 })
  ]);

  const metrics = await value.metrics();
  const bucket = metrics.buckets.find(b => b.dimensions.type === 'attempt.finish' && b.dimensions.source === 'opencode');
  expect(bucket).toMatchObject({
    count: 2,
    inputTokens: 430,
    outputTokens: 44,
    cachedInputTokens: 50,
    uncachedInputTokens: 165,
    unknownCachedInput: 1,
    reasoningTokens: 5,
    unknownReasoning: 1,
    unknownInput: 0,
    unknownOutput: 0
  });
});

it('retains passed user request chains under heavy maintenance churn and reconciles summary with hourly metrics (reconcile-diag-counts-1)', async () => {
  const hour = 3_600_000, since = Date.UTC(2026, 11, 15, 0), window = { since, until: since + hour };
  let now = since;
  const value = await store(undefined, { maxEvents: 1000, maxAgeMs: 24 * hour, now: () => now });

  // Record 200 passed user requests and 11 failed user requests with full start/attempt/finish chains.
  for (let i = 0; i < 200; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 1_000 + i;
    value.record(event({ at, requestId, type: 'request.start', kind: 'user', outcome: undefined }));
    value.record(event({ at, requestId, attemptId, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    value.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed', inputTokens: 100, outputTokens: 20 }));
    value.record(event({ at, requestId, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed', durationMs: 50 }));
  }
  for (let i = 0; i < 11; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 2_000 + i;
    value.record(event({ at, requestId, type: 'request.start', kind: 'user', outcome: undefined }));
    value.record(event({ at, requestId, attemptId, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    value.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'failed', errorCode: 'upstream' }));
    value.record(event({ at, requestId, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'failed', errorCode: 'upstream', durationMs: 80 }));
  }
  await value.flush();

  // Record failed maintenance and setup probes plus 2,000 skipped maintenance checks (4,000+ rows).
  for (let i = 0; i < 28; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 3_000 + i;
    value.record(event({ at, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    value.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'maintenance', source: 'probe', outcome: 'failed', errorCode: 'upstream' }));
    value.record(event({ at, requestId, type: 'request.finish', kind: 'maintenance', source: 'probe', outcome: 'failed', errorCode: 'upstream' }));
  }
  for (let i = 0; i < 5; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 4_000 + i;
    value.record(event({ at, requestId, type: 'request.start', kind: 'setup', outcome: undefined }));
    value.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'setup', source: 'setup-src', outcome: 'failed', errorCode: 'upstream' }));
    value.record(event({ at, requestId, type: 'request.finish', kind: 'setup', source: 'setup-src', outcome: 'failed', errorCode: 'upstream' }));
  }
  for (let i = 0; i < 2000; i++) {
    const requestId = randomUUID(), at = since + 5_000 + i;
    value.record(event({ at, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    value.record(event({ at, requestId, type: 'request.finish', kind: 'maintenance', source: 'kilo', outcome: 'skipped' }));
    if (i % 200 === 199) await value.flush();
  }
  await value.flush();
  now = window.until;

  // Paginate all retained events to verify every user chain survived pruning.
  const retained: DiagnosticEvent[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await value.list({ after, limit: 500 });
    retained.push(...page.events);
    if (page.events.length < 500 || !page.nextCursor) break;
    after = page.nextCursor;
  }
  expect(retained).toHaveLength(1000);
  expect(retained.filter(row => row.kind === 'user' && row.type === 'request.start')).toHaveLength(211);
  expect(retained.filter(row => row.kind === 'user' && row.type === 'request.finish' && row.outcome === 'passed')).toHaveLength(200);
  expect(retained.filter(row => row.kind === 'user' && row.type === 'request.finish' && row.outcome === 'failed')).toHaveLength(11);

  const metrics = await value.metrics(window);
  const summary = await value.summary({ since });
  const aggregated = aggregateDiagnosticMetrics(metrics);

  expect(summary.requests).toEqual({ total: 211, succeeded: 200, failed: 11, cancelled: 0 });
  expect(summary.attempts).toMatchObject({ total: 211, succeeded: 200, failed: 11, cancelled: 0, inputTokens: 20000, outputTokens: 4000 });
  expect(summary.providers).toEqual([expect.objectContaining({ source: 'kilo', total: 211, succeeded: 200, failed: 11 })]);
  expect(aggregated.totals).toMatchObject({
    requests: 211, requestsPassed: 200, requestsFailed: 11, requestsCancelled: 0,
    attempts: 211, succeeded: 200, failed: 11, cancelled: 0, failovers: 0
  });
  expect(buildRecoveryAudit(retained, window, metrics)).toMatchObject({
    passed: 200, classified: 200, failed: 11, classifiedFailures: 11, countsMatch: true
  });
});

it('upgrades pre-existing diagnostics.db indexes and protects user lifecycle chains under incident saturation', async () => {
  const path = await directory(), at = Date.UTC(2026, 11, 15, 12);
  // Seed a pre-upgrade SQLite database with the old non-user-scoped lifecycle and eviction indexes.
  const db = createClient({ url: pathToFileURL(join(path, 'diagnostics.db')).href });
  try {
    await db.executeMultiple(`
      CREATE TABLE diagnostic_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        at INTEGER NOT NULL, request_id TEXT NOT NULL, source TEXT, type TEXT NOT NULL, outcome TEXT, data TEXT NOT NULL,
        incident INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX diagnostic_events_request_lifecycle ON diagnostic_events(seq) WHERE type IN ('request.start','request.finish');
      CREATE INDEX diagnostic_events_eviction ON diagnostic_events(CASE WHEN incident=1 THEN 2 WHEN type='route.skip' THEN 0 ELSE 1 END,seq);
    `);
    const olderIncidents = Array.from({ length: 50 }, (_, i) =>
      event({ at: at - 10_000 + i, kind: 'maintenance', type: 'request.finish', outcome: 'failed', source: 'probe' })
    );
    await db.batch(olderIncidents.map(row => ({
      sql: 'INSERT INTO diagnostic_events(id,at,request_id,source,type,outcome,data,incident) VALUES(?,?,?,?,?,?,?,1)',
      args: [row.id, row.at, row.requestId, row.source ?? null, row.type, row.outcome ?? null, JSON.stringify(row)]
    })), 'write');
  } finally { db.close(); }
  await chmod(join(path, 'diagnostics.db'), 0o600);

  const value = await store(path, { maxEvents: 60, now: () => at });
  expect(value.health().available).toBe(true);

  const checkDb = createClient({ url: pathToFileURL(join(path, 'diagnostics.db')).href });
  try {
    const indexes = (await checkDb.execute("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='diagnostic_events'"))
      .rows.map(row => String(row.name));
    expect(indexes).toContain('diagnostic_events_user_request_lifecycle');
    expect(indexes).toContain('diagnostic_events_maintenance_skipped');
    expect(indexes).toContain('diagnostic_events_eviction');
    const keys = await checkDb.execute('PRAGMA index_info(diagnostic_events_eviction)');
    expect(keys.rows.map(row => row.name)).toEqual([null, 'seq', null]);
    expect(indexes).not.toContain('diagnostic_events_request_lifecycle');
    expect(indexes).not.toContain('diagnostic_events_eviction_v2');
  } finally { checkDb.close(); }

  // With maxEvents=60 (lifecycleReserve=6, attemptReserve=6) and 50 existing incident rows,
  // 3 complete user chains (6 request markers + 6 attempt markers) must survive 200 skipped maintenance checks.
  const userIds: string[] = [];
  for (let i = 0; i < 3; i++) {
    const requestId = randomUUID(), attemptId = randomUUID();
    userIds.push(requestId);
    value.record(event({ at: at + i, requestId, type: 'request.start', kind: 'user', outcome: undefined }));
    value.record(event({ at: at + i, requestId, attemptId, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    value.record(event({ at: at + i, requestId, attemptId, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed' }));
    value.record(event({ at: at + i, requestId, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed' }));
  }
  await value.flush();
  for (let i = 0; i < 200; i++) {
    const requestId = randomUUID();
    value.record(event({ at: at + 100 + i, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    value.record(event({ at: at + 100 + i, requestId, type: 'request.finish', kind: 'maintenance', source: 'kilo', outcome: 'skipped' }));
  }
  await value.flush();

  const events = (await value.list({ limit: 500 })).events;
  expect(events).toHaveLength(60);
  for (const requestId of userIds) {
    expect(events.filter(row => row.requestId === requestId).map(row => row.type))
      .toEqual(['request.start', 'attempt.start', 'attempt.finish', 'request.finish']);
  }
});

it('keeps successful maintenance probe traces intact while evicting skipped maintenance probes first', async () => {
  const hour = 3_600_000, since = Date.UTC(2026, 11, 15, 0);
  let now = since;
  const value = await store(undefined, { maxEvents: 100, maxAgeMs: 24 * hour, now: () => now });

  // Record a complete 4-event successful maintenance probe plus 10 passed user chains (44 rows total).
  const probeReq = randomUUID(), probeAttempt = randomUUID();
  value.record(event({ at: since + 100, requestId: probeReq, type: 'request.start', kind: 'maintenance', outcome: undefined }));
  value.record(event({ at: since + 101, requestId: probeReq, attemptId: probeAttempt, type: 'attempt.start', kind: 'maintenance', source: 'probe', outcome: undefined }));
  value.record(event({ at: since + 102, requestId: probeReq, attemptId: probeAttempt, type: 'attempt.finish', kind: 'maintenance', source: 'probe', outcome: 'passed', inputTokens: 10, outputTokens: 2 }));
  value.record(event({ at: since + 103, requestId: probeReq, type: 'request.finish', kind: 'maintenance', source: 'probe', outcome: 'passed', durationMs: 20 }));
  for (let i = 0; i < 10; i++) {
    const requestId = randomUUID(), attemptId = randomUUID();
    value.record(event({ at: since + 200 + i, requestId, type: 'request.start', kind: 'user', outcome: undefined }));
    value.record(event({ at: since + 200 + i, requestId, attemptId, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    value.record(event({ at: since + 200 + i, requestId, attemptId, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed' }));
    value.record(event({ at: since + 200 + i, requestId, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed' }));
  }
  await value.flush();

  // Flood with 500 skipped maintenance probes (1,000 rows) under maxEvents=100.
  for (let i = 0; i < 500; i++) {
    const requestId = randomUUID();
    value.record(event({ at: since + 1_000 + i, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    value.record(event({ at: since + 1_000 + i, requestId, type: 'request.finish', kind: 'maintenance', source: 'kilo', outcome: 'skipped' }));
    if (i % 100 === 99) await value.flush();
  }
  await value.flush();
  now = since + hour;

  const probeTrace = (await value.trace(probeReq)).events;
  expect(probeTrace.map(row => row.type)).toEqual(['request.start', 'attempt.start', 'attempt.finish', 'request.finish']);
  const retained = (await value.list({ limit: 500 })).events;
  expect(retained).toHaveLength(100);
  expect(retained.filter(row => row.kind === 'user' && row.type === 'request.finish')).toHaveLength(10);
});

it('reconciles summary counts from hourly rollups after upgrading a database already pruned by main (reconcile-diag-counts-1)', async () => {
  const path = await directory(), hour = 3_600_000, since = Date.UTC(2026, 11, 15, 0);
  let now = since;

  // Populate a database with 362 passed + 11 failed user chains, 28 failed maintenance, 5 failed setup,
  // and 600 skipped maintenance checks, then simulate main's old pruning that evicted user passes.
  const seeded = await store(path, { maxEvents: 10_000, maxAgeMs: 24 * hour, now: () => now });
  for (let i = 0; i < 362; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 1_000 + i;
    seeded.record(event({ at, requestId, type: 'request.start', kind: 'user', outcome: undefined }));
    seeded.record(event({ at, requestId, attemptId, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    seeded.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed', inputTokens: 100, outputTokens: 20 }));
    seeded.record(event({ at, requestId, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed', durationMs: 40 }));
    if (i % 100 === 99) await seeded.flush();
  }
  for (let i = 0; i < 11; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 2_000 + i;
    seeded.record(event({ at, requestId, type: 'request.start', kind: 'user', outcome: undefined }));
    seeded.record(event({ at, requestId, attemptId, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    seeded.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'failed', errorCode: 'upstream' }));
    seeded.record(event({ at, requestId, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'failed', errorCode: 'upstream', durationMs: 70 }));
  }
  for (let i = 0; i < 28; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 3_000 + i;
    seeded.record(event({ at, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    seeded.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'maintenance', source: 'probe', outcome: 'failed', errorCode: 'upstream' }));
    seeded.record(event({ at, requestId, type: 'request.finish', kind: 'maintenance', source: 'probe', outcome: 'failed', errorCode: 'upstream' }));
  }
  for (let i = 0; i < 5; i++) {
    const requestId = randomUUID(), attemptId = randomUUID(), at = since + 4_000 + i;
    seeded.record(event({ at, requestId, type: 'request.start', kind: 'setup', outcome: undefined }));
    seeded.record(event({ at, requestId, attemptId, type: 'attempt.finish', kind: 'setup', source: 'setup-src', outcome: 'failed', errorCode: 'upstream' }));
    seeded.record(event({ at, requestId, type: 'request.finish', kind: 'setup', source: 'setup-src', outcome: 'failed', errorCode: 'upstream' }));
  }
  for (let i = 0; i < 600; i++) {
    const requestId = randomUUID(), at = since + 5_000 + i;
    seeded.record(event({ at, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    seeded.record(event({ at, requestId, type: 'request.finish', kind: 'maintenance', source: 'kilo', outcome: 'skipped' }));
    if (i % 100 === 99) await seeded.flush();
  }
  await seeded.close();

  // Apply main's old non-user-scoped prune (maxEvents=500, lifecycleReserve=50, attemptReserve=50)
  // so every passed user request.finish and most passed user attempt.finish rows are gone before upgrade.
  const rawDb = createClient({ url: pathToFileURL(join(path, 'diagnostics.db')).href });
  try {
    await rawDb.execute({
      sql: `DELETE FROM diagnostic_events WHERE seq IN (
        SELECT seq FROM diagnostic_events WHERE seq NOT IN (
          SELECT seq FROM diagnostic_events WHERE type IN ('request.start','request.finish') ORDER BY seq DESC LIMIT 50
        )
        AND seq NOT IN (
          SELECT seq FROM diagnostic_events WHERE type IN ('attempt.start','attempt.finish')
            AND CASE WHEN json_valid(data) THEN json_extract(data,'$.kind')='user' AND json_extract(data,'$.attemptId') IS NOT NULL END
          ORDER BY seq DESC LIMIT 50
        )
        ORDER BY CASE WHEN incident=1 THEN 2 WHEN type='route.skip' THEN 0 ELSE 1 END, seq
        LIMIT max(0,(SELECT count(*) FROM diagnostic_events)-500)
      )`,
      args: []
    });
    const remainingUserPassed = Number((await rawDb.execute(
      "SELECT count(*) AS count FROM diagnostic_events WHERE type='request.finish' AND outcome='passed' AND json_extract(data,'$.kind')='user'"
    )).rows[0]?.count);
    expect(remainingUserPassed).toBe(0);
  } finally { rawDb.close(); }

  // Reopen the already-pruned database on the upgraded store and verify summary matches hourly metrics
  // for hour-aligned, default 24h rolling (starting inside the first hour with all events inside), and
  // mid-hour windows that cannot recover exact boundary counts.
  now = since + 24 * hour + 500;
  const upgraded = await store(path, { maxEvents: 500, maxAgeMs: 48 * hour, now: () => now });
  const summaryAligned = await upgraded.summary({ since });
  const summaryDefaultRolling = await upgraded.summary();
  for (const summary of [summaryAligned, summaryDefaultRolling]) {
    expect(summary.requests).toEqual({ total: 373, succeeded: 362, failed: 11, cancelled: 0 });
    expect(summary.attempts).toMatchObject({ total: 373, succeeded: 362, failed: 11, cancelled: 0, inputTokens: 36200, outputTokens: 7240 });
    expect(summary.providers).toEqual([expect.objectContaining({ source: 'kilo', total: 373, succeeded: 362, failed: 11 })]);
    expect(summary.coverage).toEqual({ complete: true, incompleteBoundaryHours: false, overflowHours: false });
  }
  const summaryMidBoundary = await upgraded.summary({ since: since + 1_500 });
  expect(summaryMidBoundary.coverage).toEqual({ complete: false, incompleteBoundaryHours: true, overflowHours: false });
});

it('uses retained raw rows for hours with hourly metric series overflow and surfaces the coverage gap', async () => {
  const hour = 3_600_000, since = Date.UTC(2026, 11, 15, 0);
  let now = since;
  const value = await store(undefined, { maxEvents: 100, maxAgeMs: 24 * hour, now: () => now });

  // Saturate the 256 hourly series cap with skipped maintenance probes on distinct sources so later events overflow.
  for (let i = 0; i < 270; i++) {
    const requestId = randomUUID(), at = since + 100 + i;
    value.record(event({ at, requestId, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    value.record(event({ at, requestId, type: 'request.finish', kind: 'maintenance', source: `probe-${i}`, outcome: 'skipped' }));
    if (i % 50 === 49) await value.flush();
  }
  const userReq = randomUUID(), userAttempt = randomUUID();
  value.record(event({ at: since + 2_000, requestId: userReq, type: 'request.start', kind: 'user', outcome: undefined }));
  value.record(event({ at: since + 2_000, requestId: userReq, attemptId: userAttempt, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
  value.record(event({ at: since + 2_001, requestId: userReq, attemptId: userAttempt, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed', inputTokens: 10, outputTokens: 2 }));
  value.record(event({ at: since + 2_002, requestId: userReq, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed', durationMs: 25 }));
  await value.flush();
  now = since + 30 * 60_000;

  const metrics = await value.metrics({ since, until: now });
  expect(metrics.coverage.overflowEvents).toBeGreaterThan(0);

  const summary = await value.summary({ since });
  expect(summary.requests).toEqual({ total: 1, succeeded: 1, failed: 0, cancelled: 0 });
  expect(summary.attempts).toMatchObject({ total: 1, succeeded: 1, failed: 0, cancelled: 0, inputTokens: 10, outputTokens: 2 });
  expect(summary.providers).toEqual([expect.objectContaining({ source: 'kilo', total: 1, succeeded: 1 })]);
  expect(summary.coverage).toEqual({ complete: false, incompleteBoundaryHours: false, overflowHours: true });
});

it('preserves and deduplicates retained pre-metrics events in a pruned partial hour and marks coverage incomplete', async () => {
  const path = await directory(), hour = 3_600_000, since = Date.UTC(2026, 11, 15, 0);
  // Seed a pre-metrics journal containing a legacy user request/attempt before metric rollups existed.
  const legacyReq = randomUUID(), legacyAttempt = randomUUID();
  const legacyEvents = [
    event({ at: since + 1_000, requestId: legacyReq, type: 'request.start', kind: 'user', outcome: undefined }),
    event({ at: since + 1_000, requestId: legacyReq, attemptId: legacyAttempt, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }),
    event({ at: since + 1_001, requestId: legacyReq, attemptId: legacyAttempt, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed', inputTokens: 50, outputTokens: 10 }),
    event({ at: since + 1_002, requestId: legacyReq, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed', durationMs: 20 })
  ];
  const db = createClient({ url: pathToFileURL(join(path, 'diagnostics.db')).href });
  try {
    await db.execute(`CREATE TABLE diagnostic_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      at INTEGER NOT NULL, request_id TEXT NOT NULL, source TEXT, type TEXT NOT NULL, outcome TEXT, data TEXT NOT NULL)`);
    await db.batch(legacyEvents.map(row => ({
      sql: 'INSERT INTO diagnostic_events(id,at,request_id,source,type,outcome,data) VALUES(?,?,?,?,?,?,?)',
      args: [row.id, row.at, row.requestId, row.source ?? null, row.type, row.outcome ?? null, JSON.stringify(row)]
    })), 'write');
  } finally { db.close(); }
  await chmod(join(path, 'diagnostics.db'), 0o600);

  // Open after metrics start (started_at = since + 1_500), record a newer user request and skipped probe churn
  // so pruning occurs in the same hour.
  let now = since + 1_500;
  const value = await store(path, { maxEvents: 40, maxAgeMs: 48 * hour, now: () => now });
  const newerReq = randomUUID(), newerAttempt = randomUUID();
  value.record(event({ at: since + 2_000, requestId: newerReq, type: 'request.start', kind: 'user', outcome: undefined }));
  value.record(event({ at: since + 2_000, requestId: newerReq, attemptId: newerAttempt, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
  value.record(event({ at: since + 2_001, requestId: newerReq, attemptId: newerAttempt, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed', inputTokens: 70, outputTokens: 15 }));
  value.record(event({ at: since + 2_002, requestId: newerReq, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed', durationMs: 30 }));
  for (let i = 0; i < 60; i++) {
    const rid = randomUUID();
    value.record(event({ at: since + 3_000 + i, requestId: rid, type: 'request.start', kind: 'maintenance', outcome: undefined }));
    value.record(event({ at: since + 3_000 + i, requestId: rid, type: 'request.finish', kind: 'maintenance', source: 'kilo', outcome: 'skipped' }));
  }
  await value.flush();

  // Default rolling window starts at since + 500 (inside the partial hour, with both legacy and newer events inside).
  now = since + 24 * hour + 500;
  const rolling = await value.summary();
  expect(rolling.requests).toEqual({ total: 2, succeeded: 2, failed: 0, cancelled: 0 });
  expect(rolling.attempts).toMatchObject({ total: 2, succeeded: 2, failed: 0, inputTokens: 120, outputTokens: 25 });
  expect(rolling.coverage).toEqual({ complete: false, incompleteBoundaryHours: false, overflowHours: false });

  // After normal pruning evicts every pre-metrics row, the same rolling window reaching before started_at
  // must still report coverage.complete: false.
  now = since + 2_500;
  for (let i = 0; i < 45; i++) {
    const rid = randomUUID(), aid = randomUUID();
    value.record(event({ at: since + 2_100 + i, requestId: rid, type: 'request.start', kind: 'user', outcome: undefined }));
    value.record(event({ at: since + 2_100 + i, requestId: rid, attemptId: aid, type: 'attempt.start', kind: 'user', source: 'kilo', outcome: undefined }));
    value.record(event({ at: since + 2_100 + i, requestId: rid, attemptId: aid, type: 'attempt.finish', kind: 'user', source: 'kilo', outcome: 'passed' }));
    value.record(event({ at: since + 2_100 + i, requestId: rid, type: 'request.finish', kind: 'user', source: 'kilo', outcome: 'passed' }));
  }
  await value.flush();
  const retainedAfterEviction = (await value.list({ limit: 500 })).events;
  expect(retainedAfterEviction.some(row => row.requestId === legacyReq)).toBe(false);

  now = since + 24 * hour + 500;
  const afterEviction = await value.summary();
  expect(afterEviction.requests).toEqual({ total: 46, succeeded: 46, failed: 0, cancelled: 0 });
  expect(afterEviction.coverage).toEqual({ complete: false, incompleteBoundaryHours: false, overflowHours: false });
});
