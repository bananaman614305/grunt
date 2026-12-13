import { setTimeout as sleep } from 'node:timers/promises';
import { daemon } from './pi.mjs';

export async function daemonJson(path) {
  const response = await fetch(daemon + '/v1/' + path, {
    signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  if (!response.ok) throw new Error(`Grunt ${path.split('?')[0]} returned HTTP ${response.status}`);
  return response.json();
}

export async function diagnosticCursor() {
  const summary = await daemonJson('diagnostics/summary');
  if (!summary.streamId || !summary.health?.available) throw new Error('Grunt persistent diagnostics are unavailable');
  let after = '0';
  return {
    async read(consume) {
      for (let pages = 0; pages < 200; pages++) {
        const page = await daemonJson(`diagnostics/events?after=${after}&limit=500`);
        if (page.streamId !== summary.streamId) throw new Error('Grunt diagnostics stream changed during the eval');
        for (const event of page.events) consume(event);
        if (page.events.length === 0) return;
        if (Number(page.nextCursor) <= Number(after)) throw new Error('Grunt diagnostics cursor did not advance');
        after = page.nextCursor;
      }
      throw new Error('Grunt diagnostics pagination exceeded its bounds');
    },
    async settle() {
      for (let retry = 0; retry < 10; retry++) {
        const current = await daemonJson('diagnostics/summary');
        if (!current.health?.available || current.streamId !== summary.streamId) return false;
        if (current.health.droppedEvents !== summary.health.droppedEvents) return false;
        if (current.health.queued === 0) return true;
        await sleep(250);
      }
      return false;
    },
  };
}

function servedModel({ finish, passedAttempts }) {
  if (finish?.outcome !== 'passed' || finish.reason === 'local') return;
  const matching = passedAttempts.filter(attempt =>
    (!finish.source || attempt.source === finish.source)
    && (!finish.model || !attempt.model || attempt.model === finish.model));
  const first = matching[0];
  if (first && matching.every(attempt => attempt.source === first.source && attempt.model === first.model)) {
    return { source: first.source ?? finish.source ?? null, model: first.model ?? null };
  }
  return { source: finish.source ?? null, model: null };
}

export function diagnosticTotals(callers, since, until = Infinity) {
  const requests = new Map();
  const attempted = new Set();
  const attemptUsage = new Map();
  const counts = new Map(callers.map(caller => [caller, {
    requests: 0, finished: 0, compositions: 0, requestComposition: {},
    attempts: 0, metered: 0, inputTokens: 0, outputTokens: 0,
  }]));
  const applyUsage = (count, event) => {
    const key = event.attemptId ?? event.id;
    const prev = attemptUsage.get(key) ?? { inputTokens: undefined, outputTokens: undefined, metered: false };
    if (Number.isSafeInteger(event.inputTokens)) {
      const nextInput = prev.inputTokens === undefined ? event.inputTokens : Math.max(prev.inputTokens, event.inputTokens);
      count.inputTokens += nextInput - (prev.inputTokens ?? 0);
      prev.inputTokens = nextInput;
    }
    if (Number.isSafeInteger(event.outputTokens)) {
      const nextOutput = prev.outputTokens === undefined ? event.outputTokens : Math.max(prev.outputTokens, event.outputTokens);
      count.outputTokens += nextOutput - (prev.outputTokens ?? 0);
      prev.outputTokens = nextOutput;
    }
    if (!prev.metered && prev.inputTokens !== undefined && prev.outputTokens !== undefined) {
      prev.metered = true;
      count.metered++;
    }
    attemptUsage.set(key, prev);
  };
  return {
    read(event) {
      if (event.at < since || event.at > until) return;
      if (event.type === 'request.start' && counts.has(event.caller)) {
        const count = counts.get(event.caller);
        requests.set(event.requestId, { count, passedAttempts: [] });
        count.requests++;
        if (event.requestComposition) {
          count.compositions++;
          for (const [key, value] of Object.entries(event.requestComposition)) {
            count.requestComposition[key] = (count.requestComposition[key] ?? 0) + value;
          }
        }
      }
      const request = requests.get(event.requestId);
      if (!request) return;
      const { count } = request;
      if (event.type === 'request.finish') {
        request.finish = event;
        count.finished++;
      }
      if (event.type === 'attempt.start' && !attempted.has(event.attemptId)) {
        attempted.add(event.attemptId);
        count.attempts++;
      }
      if (event.type === 'attempt.finish') {
        if (event.outcome === 'passed') request.passedAttempts.push(event);
        if (!attempted.has(event.attemptId)) count.attempts++;
        applyUsage(count, event);
      }
      if (event.type === 'attempt.usage' && event.attemptId) {
        applyUsage(count, event);
      }
    },
    get(caller) {
      const count = counts.get(caller);
      const models = new Map();
      for (const request of requests.values()) {
        if (request.count !== count) continue;
        const served = servedModel(request);
        if (!served) continue;
        const key = JSON.stringify([served.source, served.model]);
        const previous = models.get(key);
        if (previous) previous.turns++;
        else models.set(key, { ...served, turns: 1 });
      }
      const servedModels = [...models.values()].sort((a, b) => b.turns - a.turns
        || (a.source ?? '').localeCompare(b.source ?? '') || (a.model ?? '').localeCompare(b.model ?? ''));
      return { ...count, servedModels };
    },
  };
}
