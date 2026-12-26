import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DECLARATIVE_OPENAI_INSTALL, type Registry } from '../src/registry.js';
import { createLocalApp } from '../src/local/api.js';
import { observeAttemptDispatch, type SafeDiagnosticMetadata } from '../src/local/diagnostic-types.js';
import { DiagnosticsStore } from '../src/local/diagnostics.js';
import type { Observation } from '../src/local/observe.js';
import { readOpenAiStream } from '../src/local/openai-stream.js';
import { providerLiveness } from '../src/local/provider-liveness.js';
import { RegistrySource } from '../src/local/registry-source.js';
import { RoutingHistory } from '../src/local/routing-history.js';
import { emitStreamReasoning, emitStreamText, estimatedInputTokens, SourceError, Sources } from '../src/local/source.js';
import type { Source } from '../src/local/source.js';
import { codingPrompt, editCall, editTool as tool, patch, readEdit, verifyEdit, verifyPatch, wrongPatch } from './coding-fixture.js';
import { verifiedWork } from './verified-work.js';

export const benchmarkEpoch = Date.UTC(2026, 11, 26, 12);
export const primary = 'benchmark-a';
export const secondary = 'benchmark-b';
export const excluded = ['benchmark-unscored', 'benchmark-inactive', 'benchmark-unavailable'] as const;
const providerModel = 'benchmark-model';
const quotaSeconds = 75;
const clientModel = 'grunt';
const registry: Registry = {
  version: 1, published: '2026-12-26', adapters: [primary, secondary, ...excluded].map(id => ({
    id, kind: 'model', modalities: ['text'], install: DECLARATIVE_OPENAI_INSTALL, signup: 'https://benchmark.invalid/signup',
    declarative: { baseUrl: 'https://benchmark.invalid', apiPath: '/v1/chat/completions', zeroPriceCheck: 'none',
      disclosure: 'Synthetic benchmark', policyVersion: '1', policyUrl: 'https://benchmark.invalid/policy' },
    model: id === excluded[0] ? 'unscored-fixture' : providerModel,
    ...(id === excluded[1] ? { status: 'inactive' } : {})
  })), modelScores: [{ family: providerModel, score: 100, context: {
    tokens: 200_000, url: 'https://benchmark.invalid/models', checkedAt: '2026-12-26'
  } }]
};

interface Task {
  id: string;
  context: 4 | 32 | 96;
  expected: 'patch' | 'tool';
  session?: string;
  stream?: true;
  cancel?: true;
}
const task = (id: string, context: Task['context'] = 4, extra: Partial<Task> = {}): Task => ({ id, context, expected: 'patch', ...extra });
const cold = task('cold-4k', 4, { session: 'sticky' });
const bound = task('warm-pinned-32k', 32, { session: 'sticky' });
const wide = task('wide-96k', 96);
const firstUser = task('interleaved-a', 4, { session: 'interleaved-a', stream: true });
const secondUser = task('interleaved-b', 32, { session: 'interleaved-b', stream: true });
const quotaPin = task('single-eligible', 4, { session: 'quota' });
const quota = task('quota-fallback', 4, { session: 'quota' });
const duringCooldown = task('during-cooldown');
const afterReopen = task('reopened-cooldown');
const toolPin = task('after-quota-reset', 4, { session: 'tools' });
const partialTool = task('partial-tool', 4, { session: 'tools', expected: 'tool', stream: true });
const committed = task('committed-text-drop', 4, { session: 'tools', stream: true });
const cancellation = task('cancel-before-output', 4, { stream: true, cancel: true });
const wrong = task('wrong-answer');

interface DrawState { id: string; random: () => number; draws: number; described: string[] }
interface Dispatch { task: string; source: string; atMs: number; estimatedInputTokens: number; rejectedBeforeProcessing: boolean }
export interface BenchmarkClock {
  /** Leave virtual time fixed while in-process HTTP and filesystem work settles. */
  flush: () => Promise<void>;
  /** Advance to the next scheduled virtual timer, if any. */
  step: () => Promise<void>;
  advance: (ms: number) => Promise<void>;
}

function seeded(seed: number, label: string) {
  let state = seed >>> 0;
  for (const char of label) state = Math.imul(state ^ char.charCodeAt(0), 16_777_619) >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return (state + .5) / 2 ** 32;
  };
}

function wait(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

const encoder = new TextEncoder();
const frame = (delta: object, finish_reason: string | null = null, usage?: object) => ({
  model: providerModel, choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {})
});
type Step = { after: number; frame: object | '[DONE]' } | { after: number; drop: true };
function providerStream(steps: Step[], signal: AbortSignal) {
  let next = 0;
  const stop = new AbortController();
  const closed = AbortSignal.any([signal, stop.signal]);
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      const step = steps[next++];
      if (!step) { controller.close(); return; }
      await wait(step.after, closed);
      if ('drop' in step) { controller.error(new Error('Synthetic stream disconnect')); return; }
      const data = typeof step.frame === 'string' ? step.frame : JSON.stringify(step.frame);
      controller.enqueue(encoder.encode(`data: ${data}\n\n`));
    },
    cancel() { stop.abort(); }
  }), { headers: { 'content-type': 'text/event-stream' } });
}

function fakeTransport(id: string, log: Dispatch[], probes: string[], draw: AsyncLocalStorage<DrawState>, epoch: number, repaired: boolean): Source {
  return {
    id, inferenceOnly: true, supportsFunctionTools: true, reportsOutput: true, reportsProgress: true,
    maxInputTokens: id === primary ? 64_000 : 128_000,
    async available() { probes.push(id); return id !== excluded[2]; },
    async complete(request, signal) {
      const state = draw.getStore();
      if (!state || request.model !== clientModel) throw new Error('Unmatched synthetic request');
      const inputTokens = estimatedInputTokens(request);
      const dispatch = { task: state.id, source: id, atMs: Date.now() - epoch, estimatedInputTokens: inputTokens, rejectedBeforeProcessing: false };
      log.push(dispatch);
      observeAttemptDispatch({ model: providerModel, account: 'configured' });
      providerLiveness()?.awaitAcceptance();
      await wait(100, signal);
      if (state.id === quota.id && id === primary) {
        dispatch.rejectedBeforeProcessing = true;
        throw new SourceError('quota', 'Synthetic provider quota', quotaSeconds);
      }
      const usage = { prompt_tokens: inputTokens, prompt_tokens_details: { cached_tokens: state.id === bound.id ? 2048 : 0 }, completion_tokens: request.tools.length ? 32 : 16 };
      const reasoning = { after: 100, frame: frame({ reasoning_content: 'Synthetic reasoning' }) } as const;
      const latency = id === primary ? 32_000 : 1_500;
      let steps: Step[];
      if (state.id === partialTool.id) {
        steps = [reasoning, { after: 100, frame: frame({ content: 'Let me check the fixture.' }) },
          { after: 200, frame: frame({ tool_calls: [{ ...editCall, index: 0, function: { ...editCall.function, arguments: editCall.function.arguments.slice(0, 8) } }] }) }];
        if (id === primary && !repaired) steps.push({ after: 250, frame: frame({}, 'tool_calls') }, { after: 10, frame: '[DONE]' });
        else steps.push({ after: 250, frame: frame({ tool_calls: [{ index: 0, function: { arguments: editCall.function.arguments.slice(8) } }] }, 'tool_calls', usage) },
          { after: 10, frame: '[DONE]' });
      } else if (state.id === committed.id) {
        steps = [reasoning, { after: 300, frame: frame({ content: 'Partial answer' }) }, { after: 200, drop: true }];
      } else {
        const content = state.id === wrong.id ? wrongPatch : patch;
        const finishAfter = state.id === bound.id && id === primary ? 31_000 : 300;
        steps = [reasoning, { after: latency, frame: frame({ content }) },
          { after: finishAfter, frame: frame({}, 'stop', usage) }, { after: 10, frame: '[DONE]' }];
      }
      let failureReason: SafeDiagnosticMetadata['failureReason'];
      try {
        return await readOpenAiStream(providerStream(steps, signal), providerModel, signal, {
          failure: reason => { failureReason = reason; }, strictToolArgs: true,
          text: text => { emitStreamText(text); }, reasoning: text => { emitStreamReasoning(text); }
        });
      } catch (error) {
        if (signal.aborted || error instanceof SourceError || !failureReason) throw error;
        throw new SourceError('upstream', 'Synthetic provider stream failure', undefined, undefined, { httpStatus: 200, failureReason });
      }
    }
  };
}

interface WireCall { index?: number; function?: { name?: string; arguments?: string } }
interface WireReply {
  choices?: { delta?: { content?: string; tool_calls?: WireCall[] }; message?: { content?: string; tool_calls?: WireCall[] }; finish_reason?: string | null }[];
  error?: object;
}
interface ClientReply { text: string; tool: WireCall | undefined; finished: boolean; firstTextMs: number | null; firstToolMs: number | null }
function clientReader(started: number) {
  const result: ClientReply = { text: '', tool: undefined, finished: false, firstTextMs: null, firstToolMs: null };
  const calls = new Map<number, { name: string; arguments: string }>();
  const receive = (reply: WireReply) => {
    const choice = reply.choices?.[0];
    const message = choice?.message ?? choice?.delta;
    if (reply.error) result.finished = false;
    if (message?.content) {
      result.text += message.content;
      if (result.text.trim()) result.firstTextMs ??= performance.now() - started;
    }
    for (const [position, { index = position, function: part }] of (message?.tool_calls ?? []).entries()) {
      const current = calls.get(index) ?? { name: '', arguments: '' };
      if (part?.name) current.name = part.name;
      if (part?.arguments) current.arguments += part.arguments;
      calls.set(index, current);
    }
    if (choice?.finish_reason === 'stop' || choice?.finish_reason === 'tool_calls') {
      result.finished = true;
      if (calls.size === 1) {
        result.tool = { function: calls.values().next().value! };
        if (readEdit(result.tool) !== null) result.firstToolMs ??= performance.now() - started;
      }
    }
  };
  return { receive, result };
}

function verify(input: Task, reply: ClientReply) {
  return reply.finished && (input.expected === 'tool' ? verifyEdit(reply.tool) : verifyPatch(reply.text));
}

async function readSse(response: Response, receive: (value: WireReply) => void) {
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      pending += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = pending.indexOf('\n\n')) >= 0) {
        const event = pending.slice(0, end);
        pending = pending.slice(end + 2);
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data !== '[DONE]') receive(JSON.parse(data) as WireReply);
        }
      }
    }
  } finally { reader.releaseLock(); }
}

function requestTask(app: ReturnType<typeof createLocalApp>, input: Task, draw: AsyncLocalStorage<DrawState>, seed: number) {
  const state: DrawState = { id: input.id, random: seeded(seed, input.id), draws: 0, described: [] };
  const controller = new AbortController();
  const started = performance.now();
  let requestId: string | null = null;
  const pending = draw.run(state, async () => {
    const { result, receive } = clientReader(started);
    let status: number | null = null;
    try {
      const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST', signal: controller.signal,
        headers: { 'content-type': 'application/json', 'x-grunt-context': 'private', ...(input.session ? { 'x-session-id': input.session } : {}) },
        body: JSON.stringify({ model: clientModel, stream: input.stream ?? false, max_tokens: 96,
          messages: [{ role: 'user', content: `${codingPrompt}${input.expected === 'tool' ? '' : ' Return only the replacement function.'}\n${'x '.repeat(input.context * 1_500)}` }],
          ...(input.expected === 'tool' ? { tools: [tool], tool_choice: 'required' } : {}) })
      });
      status = response.status;
      requestId = response.headers.get('x-grunt-request-id');
      if (response.headers.get('content-type')?.includes('text/event-stream')) await readSse(response, receive);
      else receive(await response.json() as WireReply);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    }
    return {
      trialId: `${seed}/${input.id}`, task: input.id, contextK: input.context, status, cancelled: controller.signal.aborted,
      verified: !controller.signal.aborted && status === 200 && verify(input, result),
      firstTextMs: result.firstTextMs, firstToolMs: result.firstToolMs, elapsedMs: performance.now() - started,
      draws: state.draws, posteriorCandidates: state.described
    };
  });
  return { pending, cancel: () => controller.abort(), requestId: () => requestId };
}

async function drive(clock: BenchmarkClock, ready: () => boolean, taskId: string, advance = true) {
  for (let steps = 0; !ready(); steps++) {
    if (steps === 2_000) throw new Error(`${taskId} exceeded the synthetic clock step budget`);
    await clock.flush();
    if (advance && !ready()) await clock.step();
  }
}

async function runArm(clock: BenchmarkClock, seed: number, arm: 'fixed' | 'full', repaired: boolean) {
  const path = await mkdtemp(join(tmpdir(), 'grunt-production-routing-'));
  const epoch = Date.now(), draw = new AsyncLocalStorage<DrawState>();
  const dispatch: Dispatch[] = [], probes: string[] = [];
  const ids = arm === 'fixed' ? [primary] : [primary, secondary, ...excluded];
  const diagnostics = await DiagnosticsStore.open({ directory: path });
  let history: RoutingHistory | undefined, sources: Sources | undefined;
  const open = async () => {
    history = await RoutingHistory.open(path);
    const wrappers = ids.map(id => new RegistrySource(fakeTransport(id, dispatch, probes, draw, epoch, repaired), () => registry));
    sources = new Sources(wrappers, {
      registry: () => registry, random: () => {
        const state = draw.getStore();
        if (!state) throw new Error('Unmatched posterior draw');
        state.draws++;
        return state.random();
      }, fleetPrior: id => {
        // drawPosterior consults the descriptions only when more than one route competes.
        draw.getStore()?.described.push(id);
        return undefined;
      }
    });
    sources.setDiagnostics(diagnostics);
    await sources.setRoutingHistory(history);
    return { sources, app: createLocalApp(sources, { cwd: path }) };
  };
  const closePool = async () => {
    try { await sources?.close(); }
    finally {
      await history?.close();
      sources = undefined;
      history = undefined;
    }
  };
  const requests: { request: ReturnType<typeof requestTask>; result: Awaited<ReturnType<typeof requestTask>['pending']> }[] = [];
  const busyWindowsMs: number[] = [];
  try {
    let runtime = await open();
    const initialHistory = await history!.snapshot();
    const run = async (input: Task, interleave?: Task) => {
      const batchStart = Date.now();
      const first = requestTask(runtime.app, input, draw, seed);
      const track = (request: ReturnType<typeof requestTask>) => {
        const tracked = request.pending.then(result => { requests.push({ request, result }); });
        void tracked.catch(() => {});
        return tracked;
      };
      const waitForDispatch = async (target: Task, request: ReturnType<typeof requestTask>) => {
        const dispatched = () => dispatch.some(entry => entry.task === target.id);
        await drive(clock, () => dispatched() || requests.some(entry => entry.request === request), target.id, false);
        if (!dispatched()) throw new Error(`${target.id} settled before the expected dispatch in ${arm}`);
      };
      const all = [track(first)];
      if (interleave || input.cancel) await waitForDispatch(input, first);
      if (interleave) {
        await clock.advance(1);
        const second = requestTask(runtime.app, interleave, draw, seed);
        all.push(track(second));
        await waitForDispatch(interleave, second);
      }
      if (input.cancel) setTimeout(first.cancel, 500);
      let settled = false;
      const done = Promise.all(all).finally(() => { settled = true; });
      // Record rejection now so the fake clock can drive the app before the batch is awaited.
      void done.catch(() => {});
      await drive(clock, () => settled, input.id);
      await done;
      busyWindowsMs.push(Date.now() - batchStart);
    };
    await run(cold);
    await run(bound);
    await run(wide);
    await run(firstUser, secondUser);
    runtime.sources.pending.add(secondary);
    await run(quotaPin);
    runtime.sources.pending.delete(secondary);
    await run(quota);
    await run(duringCooldown);
    await runtime.sources.flushRoutingHistory();
    const before = await history!.snapshot();
    const holdBefore = runtime.sources.observationRoutes().find(row => row.id === primary)?.cooldown;
    await closePool();
    runtime = await open();
    const reopened = await history!.snapshot();
    const holdAfter = runtime.sources.observationRoutes().find(row => row.id === primary)?.cooldown;
    await run(afterReopen);
    if (holdAfter?.until) await clock.advance(Math.max(0, holdAfter.until - Date.now() + 1));
    runtime.sources.pending.add(secondary);
    await run(toolPin);
    runtime.sources.pending.delete(secondary);
    await run(cancellation);
    await run(wrong);
    await run(partialTool);
    await run(committed);
    const elapsedMs = Date.now() - epoch;
    await diagnostics.flush();
    const observation = await (await runtime.app.request('http://127.0.0.1:8788/v1/observe?limit=100')).json() as Observation;
    const results = requests.map(({ request, result }) => {
      const observed = observation.completed.find(entry => entry.id === request.requestId());
      const sent = dispatch.filter(entry => entry.task === result.task);
      const remaining = [...(observed?.attempts ?? [])];
      const attempts = sent.map(entry => {
        const index = remaining.findIndex(row => row.provider === entry.source);
        const attempt = index === -1 ? undefined : remaining.splice(index, 1)[0];
        return { source: entry.source, durationMs: attempt?.durationMs, outcome: attempt?.outcome,
          errorCode: attempt?.errorCode, failureReason: attempt?.failureReason,
          inputTokens: attempt?.tokens.input ?? null, cachedInputTokens: attempt?.tokens.cachedInput ?? null,
          outputTokens: attempt?.tokens.output ?? null, estimatedInputTokens: entry.estimatedInputTokens,
          rejectedBeforeProcessing: entry.rejectedBeforeProcessing };
      });
      const usage = verifiedWork([{ ...result, attempts }], result.elapsedMs);
      return { ...result, usage, firstUsableMs: [result.firstTextMs, result.firstToolMs].reduce<number | null>((a, b) => a === null ? b : b === null ? a : Math.min(a, b), null),
        serverFirstUsableMs: observed?.firstUsableOutputMs ?? null, serverFirstTextMs: observed?.firstTextMs ?? null,
        serverFirstToolMs: observed?.firstToolMs ?? null, outputDelivery: observed?.outputDelivery ?? null, errorCode: observed?.errorCode ?? null,
        skips: observed?.routeDecisions.filter(entry => entry.decision === 'skipped').map(entry => ({ source: entry.route, reason: entry.reason })) ?? [], attempts };
    });
    const normalizeHold = (hold: typeof holdAfter) => hold ? { reason: hold.reason, expiresAtMs: hold.until === null ? null : hold.until - epoch } : null;
    return { seed, arm, configuredSources: ids, elapsedMs, activeMs: busyWindowsMs.reduce((sum, duration) => sum + duration, 0), dispatch, probes, results,
      history: { initialRows: initialHistory.performance.length, performanceRows: reopened.performance.length,
        persisted: JSON.stringify([...before.performance].sort(historyOrder)) === JSON.stringify([...reopened.performance].sort(historyOrder))
          && JSON.stringify(before.backoff) === JSON.stringify(reopened.backoff), before: normalizeHold(holdBefore), after: normalizeHold(holdAfter) } };
  } finally {
    try { await closePool(); }
    finally { try { await diagnostics.close(); } finally { await rm(path, { recursive: true, force: true }); } }
  }
}

function historyOrder(a: { source: string; profile: string }, b: { source: string; profile: string }) {
  return a.source.localeCompare(b.source) || a.profile.localeCompare(b.profile);
}

type Run = Awaited<ReturnType<typeof runArm>>;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
function summarize(runs: Run[]) {
  const tasks = runs.flatMap(run => run.results), passed = tasks.filter(task => task.verified);
  const attempts = tasks.flatMap(task => task.attempts), transportAttempts = sum(runs.map(run => run.dispatch.length));
  const latencies = passed.flatMap(task => task.firstUsableMs === null ? [] : [task.firstUsableMs]).sort((a, b) => a - b);
  const p = (fraction: number) => latencies[Math.ceil(fraction * latencies.length) - 1] ?? null;
  const elapsedMs = sum(runs.map(run => run.elapsedMs)), activeMs = sum(runs.map(run => run.activeMs));
  const usage = verifiedWork(tasks, elapsedMs);
  return { ...usage, cancelled: tasks.filter(task => task.cancelled).length, activeMs,
    verifiedByMs: Object.fromEntries([30_000, 60_000, 120_000].map(ms => [ms, passed.filter(task => task.elapsedMs <= ms).length / tasks.length])),
    p50VerifiedUsableMs: p(.5), p95VerifiedUsableMs: p(.95), missingClientOutput: tasks.filter(task => task.firstUsableMs === null).length,
    missingServerOutput: tasks.filter(task => task.serverFirstUsableMs === null).length,
    failedTaskMs: sum(tasks.filter(task => !task.verified).map(task => task.elapsedMs)),
    failedAttemptMs: sum(attempts.filter(attempt => attempt.outcome === 'failed').map(attempt => attempt.durationMs ?? 0)),
    cancelledAttemptMs: sum(attempts.filter(attempt => attempt.outcome === 'cancelled').map(attempt => attempt.durationMs ?? 0)),
    attempts: transportAttempts, retries: sum(tasks.map(task => Math.max(0, task.attempts.length - 1))),
    observedTokensPerVerifiedTask: passed.length ? (usage.observedInputTokens + usage.observedOutputTokens) / passed.length : null };
}

export async function replayProductionRouting(clock: BenchmarkClock, seeds = [17, 291, 4099], options: { repairedPartial?: boolean } = {}) {
  if (new Set(seeds).size !== seeds.length) throw new Error('Duplicate trial seed');
  const trials = [];
  for (const seed of seeds) trials.push({ seed,
    fixed: await runArm(clock, seed, 'fixed', options.repairedPartial ?? false),
    full: await runArm(clock, seed, 'full', options.repairedPartial ?? false) });
  const fixed = summarize(trials.map(trial => trial.fixed)), full = summarize(trials.map(trial => trial.full));
  return { version: 2, mode: 'offline-production-routing', model: clientModel, node: process.version, fixtureRegistryPublished: registry.published, trials,
    fixed, full,
    efficiencyComparable: fixed.verifiedPerMillionInput !== null && full.verifiedPerMillionInput !== null,
    measured: 'Virtual elapsed time includes the quota reset. Concurrent tasks share the same elapsed window. Output is timed at the synthetic HTTP client. Hidden tests run on the delivered replacement function. Synthetic usage uses request size estimates. Only simulated pre-processing refusals count as unreported zero. Missing usage precludes a definitive efficiency comparison.' };
}
