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

export function diagnosticTotals(callers) {
  const requests = new Map();
  const attempted = new Set();
  const counts = new Map(callers.map(caller => [caller, {
    requests: 0, finished: 0, compositions: 0, requestComposition: {},
    attempts: 0, metered: 0, inputTokens: 0, outputTokens: 0,
  }]));
  return {
    read(event) {
      if (event.type === 'request.start' && counts.has(event.caller)) {
        const count = counts.get(event.caller);
        requests.set(event.requestId, count);
        count.requests++;
        if (event.requestComposition) {
          count.compositions++;
          for (const [key, value] of Object.entries(event.requestComposition)) {
            count.requestComposition[key] = (count.requestComposition[key] ?? 0) + value;
          }
        }
      }
      const count = requests.get(event.requestId);
      if (!count) return;
      if (event.type === 'request.finish') count.finished++;
      if (event.type === 'attempt.start' && !attempted.has(event.attemptId)) {
        attempted.add(event.attemptId);
        count.attempts++;
      }
      if (event.type === 'attempt.finish') {
        if (!attempted.has(event.attemptId)) count.attempts++;
        if (Number.isSafeInteger(event.inputTokens)) count.inputTokens += event.inputTokens;
        if (Number.isSafeInteger(event.outputTokens)) count.outputTokens += event.outputTokens;
        if (Number.isSafeInteger(event.inputTokens) && Number.isSafeInteger(event.outputTokens)) count.metered++;
      }
    },
    get: caller => counts.get(caller),
  };
}
