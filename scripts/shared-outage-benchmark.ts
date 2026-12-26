// Run with pnpm exec tsx scripts/shared-outage-benchmark.ts on each revision.
// Two already-running router instances use separate connections to one SQLite
// store. Only the HTTP transport and credential retrieval are synthetic.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DECLARATIVE_OPENAI_INSTALL, type Registry } from '../src/registry.js';
import { DeclarativeApi } from '../src/local/declarative-api.js';
import { RegistrySource } from '../src/local/registry-source.js';
import { RoutingHistory } from '../src/local/routing-history.js';
import { Sources, SourceError } from '../src/local/source.js';

const route = 'runcrate';
const origin = 'https://benchmark.invalid';
const model = 'benchmark-model';
const registry: Registry = {
  version: 1, published: '2026-12-26', adapters: [{
    id: route, kind: 'model', modalities: ['text'], install: DECLARATIVE_OPENAI_INSTALL,
    signup: origin + '/signup', model,
    declarative: { baseUrl: origin, apiPath: '/v1/chat/completions', zeroPriceCheck: 'none', compatibleApi: { noConsent: true },
      disclosure: 'Offline fixture', policyVersion: '1', policyUrl: origin + '/policy' }
  }],
  modelScores: [{ family: model, score: 100, context: { tokens: 200_000, url: origin + '/models', checkedAt: '2026-12-26' } }]
};

export async function replaySharedOutage(sameCredential: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-scope-benchmark-'));
  const close: (() => Promise<void>)[] = [];
  const start = Date.UTC(2026, 11, 26, 12);
  let time = start, dispatches = 0, http429 = 0;
  const now = () => time;
  const reset = start + 120_000;
  const originalNow = Date.now;
  Date.now = now;
  const open = async (token: string) => {
    const history = await RoutingHistory.open(directory);
    const provider = new DeclarativeApi(route, {
      directory, registry: () => registry, now,
      loadGrant: async () => ({ base_url: origin, token }),
      fetcher: async (url, init) => {
        if (String(url) !== origin + '/v1/chat/completions' || init?.method !== 'POST'
          || new Headers(init.headers).get('authorization') !== 'Bearer ' + token) throw new Error('Unexpected transport');
        dispatches++;
        if (token === 'synthetic-shared' && time < reset) {
          http429++;
          return Response.json({ error: { type: 'rate_limit_exceeded' } }, {
            status: 429, headers: { 'Retry-After': String(Math.ceil((reset - time) / 1000)), 'RateLimit-Scope': 'account' }
          });
        }
        return Response.json({ model, choices: [{ message: { content: '42' }, finish_reason: 'stop' }] });
      }
    });
    const pool = new Sources([new RegistrySource(provider, () => registry)], { registry: () => registry, now });
    close.push(async () => { try { await pool.close(); } finally { await history.close(); } });
    await pool.setRoutingHistory(history);
    return pool;
  };
  try {
    const observer = await open('synthetic-shared');
    const client = await open(sameCredential ? 'synthetic-shared' : 'synthetic-independent');
    const check = await observer.check(route, new AbortController().signal);
    if (check.outcome !== 'failed' || check.code !== 'quota' || http429 !== 1) throw new Error('Missing maintenance 429');
    const requests = [];
    for (const seconds of [30, 60, 90, 119, 120]) {
      time = start + seconds * 1000;
      const before = dispatches;
      try {
        const reply = await client.complete({
          model: 'grunt', cwd: directory, messages: [{ role: 'user', content: 'What is 6 times 7?' }], tools: [], stream: false
        }, new AbortController().signal);
        if (reply.text !== '42') throw new Error('Wrong synthetic result');
        requests.push({ seconds, dispatches: dispatches - before, usable: true });
      } catch (error) {
        if (!(error instanceof SourceError) || error.code !== 'quota') throw error;
        requests.push({ seconds, dispatches: dispatches - before, usable: false });
      }
    }
    return { sameCredential, dispatches, http429, requests };
  } finally {
    Date.now = originalNow;
    try { await Promise.all(close.map(release => release())); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify([await replaySharedOutage(true), await replaySharedOutage(false)], null, 2));
}
