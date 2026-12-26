import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DECLARATIVE_OPENAI_INSTALL, type DeclarativeAdapter, type Registry } from '../registry.js';
import { createLocalApp } from './api.js';
import { DeclarativeApi } from './declarative-api.js';
import { RegistrySource } from './registry-source.js';
import { RoutingHistory } from './routing-history.js';
import { Sources } from './source.js';

const route = 'runcrate';
const origin = 'https://capacity-test.example';
const upstreamModel = 'capacity-test-model';
const adapter: DeclarativeAdapter = {
  id: route, kind: 'model', modalities: ['text'], install: DECLARATIVE_OPENAI_INSTALL,
  signup: `${origin}/signup`, model: upstreamModel,
  declarative: {
    baseUrl: origin, apiPath: '/v1/chat/completions', zeroPriceCheck: 'none', compatibleApi: { noConsent: true },
    disclosure: 'Offline HTTP fixture', policyVersion: '1', policyUrl: `${origin}/privacy`
  }
};
const published: Registry = {
  version: 1, published: '2026-12-26', adapters: [adapter], modelScores: [{ family: upstreamModel, score: 100,
    context: { tokens: 200_000, url: `${origin}/models`, checkedAt: '2026-12-26' } }]
};
const registry = () => published;
const sharedToken = 'synthetic-shared-provider-token';
const independentToken = 'synthetic-independent-provider-token';
const start = Date.UTC(2026, 11, 26, 12);
const retrySeconds = 120;

async function capacityFixture() {
  let time = start, limited = false;
  const now = () => time;
  const directory = await mkdtemp(join(tmpdir(), 'grunt-shared-provider-capacity-'));
  const clock = vi.spyOn(Date, 'now').mockImplementation(now);
  const close: (() => Promise<void>)[] = [];
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const authorization = new Headers(init?.headers).get('authorization');
    expect(String(url)).toBe(`${origin}/v1/chat/completions`);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body)).model).toBe(upstreamModel);
    if (limited && authorization === `Bearer ${sharedToken}` && now() < start + retrySeconds * 1000) {
      return Response.json({ error: { type: 'rate_limit_exceeded' } }, {
        status: 429, headers: { 'Retry-After': String(retrySeconds), 'RateLimit-Scope': 'account' }
      });
    }
    expect([`Bearer ${sharedToken}`, `Bearer ${independentToken}`]).toContain(authorization);
    return Response.json({ model: upstreamModel, choices: [{ message: { content: 'Synthetic reply' }, finish_reason: 'stop' }] });
  });
  const open = async (credential: string | (() => string | Promise<string>), port: number) => {
    const history = await RoutingHistory.open(directory);
    const provider = new DeclarativeApi(route, { directory, registry, fetcher, now,
      loadGrant: async () => ({ base_url: origin, token: typeof credential === 'string' ? credential : await credential() }) });
    const sources = new Sources([new RegistrySource(provider, registry)], { registry, now });
    close.push(async () => { try { await sources.close(); } finally { await history.close(); } });
    await sources.setRoutingHistory(history);
    const app = createLocalApp(sources, { cwd: directory, port });
    const request = (path: string, body?: object) => app.request(`http://127.0.0.1:${port}${path}`, body && {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-grunt-context': 'private', 'x-session-id': 'capacity-fixture-session' }, body: JSON.stringify(body)
    });
    return {
      check: () => sources.check(route, AbortSignal.timeout(1000)),
      complete: () => request('/v1/chat/completions', { model: 'grunt', messages: [{ role: 'user', content: 'Return a short synthetic reply.' }] }),
      retryStatus: () => request('/v1/retry-status', { toolsRequired: false }),
      status: () => request('/v1/status')
    };
  };
  return {
    open, fetcher, limit: () => { limited = true; }, setTime: (at: number) => { time = at; },
    async dispose() {
      try { await Promise.all(close.map(release => release())); }
      finally {
        clock.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

it('honors a maintenance 429 across already-running routers and resumes dispatch at the credential reset', async () => {
  const { open, fetcher, limit, setTime, dispose } = await capacityFixture();
  try {
    const observer = await open(sharedToken, 8788);
    const client = await open(sharedToken, 8789);
    const otherCredential = await open(independentToken, 8790);
    expect((await client.complete()).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(1);

    limit();
    const retryAt = start + retrySeconds * 1000;
    expect(await observer.check()).toEqual({ outcome: 'failed', code: 'quota', retryAt });
    expect(fetcher).toHaveBeenCalledTimes(2);

    setTime(start + 30_000);
    const blocked = await client.complete();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('90');
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await (await client.retryStatus()).json()).toMatchObject({ ready: false, retryAt, retryAfterMs: 90_000 });
    const status = await (await client.status()).json();
    expect(status).toMatchObject({ sources: [{ id: route, routable: false, retryAt }] });
    expect(JSON.stringify(status)).not.toContain(sharedToken);
    expect(await observer.check()).toEqual({ outcome: 'deferred', code: 'quota', retryAt });
    expect(fetcher).toHaveBeenCalledTimes(2);

    expect((await otherCredential.complete()).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(3);

    setTime(retryAt - 1);
    const beforeReset = await client.complete();
    expect(beforeReset.status).toBe(429);
    expect(beforeReset.headers.get('retry-after')).toBe('1');
    expect(fetcher).toHaveBeenCalledTimes(3);

    setTime(retryAt);
    const recovered = await client.complete();
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get('x-grunt-source')).toBe(route);
    expect(await recovered.json()).toMatchObject({ choices: [{ message: { content: 'Synthetic reply' } }] });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(await (await client.retryStatus()).json()).toMatchObject({ ready: true });
  } finally { await dispose(); }
});

it('checks the held credential again when it changes between routing and provider dispatch', async () => {
  const { open, fetcher, limit, setTime, dispose } = await capacityFixture();
  let token = independentToken, rotateOnRead = false;
  const readCredential = vi.fn(() => {
    const snapshot = token;
    if (rotateOnRead) {
      token = sharedToken;
      rotateOnRead = false;
    }
    return snapshot;
  });
  try {
    const observer = await open(sharedToken, 8788);
    const client = await open(readCredential, 8789);
    expect((await client.complete()).status).toBe(200);
    limit();
    const retryAt = start + retrySeconds * 1000;
    expect(await observer.check()).toEqual({ outcome: 'failed', code: 'quota', retryAt });
    expect(fetcher).toHaveBeenCalledTimes(2);

    readCredential.mockClear();
    rotateOnRead = true;
    setTime(start + 30_000);
    const blocked = await client.complete();
    expect(readCredential.mock.results.map(result => result.value).slice(0, 2)).toEqual([independentToken, sharedToken]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('90');
    expect(await (await client.retryStatus()).json()).toMatchObject({ ready: false, retryAt, retryAfterMs: 90_000 });

    setTime(retryAt);
    expect((await client.complete()).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally { await dispose(); }
});

it('honors a sibling hold recorded after source selection while the same credential is being prepared', async () => {
  const { open, fetcher, limit, setTime, dispose } = await capacityFixture();
  const preparing = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let readsUntilPause = 0;
  const readCredential = async () => {
    if (readsUntilPause > 0 && --readsUntilPause === 0) {
      preparing.resolve();
      await resume.promise;
    }
    return sharedToken;
  };
  try {
    const observer = await open(sharedToken, 8788);
    const client = await open(readCredential, 8789);
    expect((await client.complete()).status).toBe(200);
    // The pinned request reads the key once for routing, then again before dispatch.
    readsUntilPause = 2;
    const pending = client.complete();
    await Promise.race([preparing.promise, pending.then(() => { throw new Error('Request settled before the credential pause'); })]);
    limit();
    const retryAt = start + retrySeconds * 1000;
    expect(await observer.check()).toEqual({ outcome: 'failed', code: 'quota', retryAt });
    expect(fetcher).toHaveBeenCalledTimes(2);

    setTime(start + 30_000);
    resume.resolve();
    const blocked = await pending;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('90');
  } finally {
    resume.resolve();
    await dispose();
  }
});
