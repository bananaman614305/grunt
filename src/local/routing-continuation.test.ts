import { legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, expect, it, vi } from 'vitest';
import { admitListed } from './fixtures/admitted-models.js';
import { SourceError } from './source.js';
import type { ModelRequest, Source } from './source.js';
import { SESSION_IDLE_TTL_MS, StickyRouter } from './routing.js';
import { SourceStatus } from './source-status.js';

const request: ModelRequest = {
  model: 'grunt',
  messages: [{ role: 'user', content: 'Continue the synthetic task.' }],
  cwd: '/tmp',
  tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
  stream: false
};
const routers: StickyRouter[] = [];
afterEach(async () => {
  await Promise.all(routers.splice(0).map(router => router.close()));
  vi.restoreAllMocks();
});

async function fixture(options: { samples?: number; slowMs?: number; fastMs?: number; random?: () => number } = {}) {
  let now = 1000;
  const slowMs = options.slowMs ?? 60000;
  const fastMs = options.fastMs ?? 1000;
  const slow: Source & { complete: ReturnType<typeof vi.fn> } = {
    id: 'kilo',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => { now += slowMs; return { text: 'slow' }; })
  };
  const fast: Source & { complete: ReturnType<typeof vi.fn> } = {
    id: 'numes',
    supportsFunctionTools: true,
    available: vi.fn(async () => true),
    complete: vi.fn(async () => { now += fastMs; return { text: 'fast' }; })
  };
  const observation = new SourceStatus([slow.id, fast.id], () => now);
  const pending = new Set<string>();
  const registry = admitListed({
    ...legacyKiloRegistry,
    adapters: [slow, fast].map(source => ({
      ...legacyKiloRegistry.adapters.find(adapter => adapter.id === source.id)!,
      weight: 1,
      fit: 'great' as const
    }))
  });
  const router = new StickyRouter([slow, fast], {
    observation,
    registry: () => registry,
    random: options.random ?? (() => 0),
    now: () => now,
    pending
  });
  routers.push(router);
  for (const source of [slow, fast]) {
    for (let i = 0; i < (options.samples ?? 5); i++) {
      await observation.complete(source, { ...request, publicContext: true }, new AbortController().signal);
    }
  }
  slow.complete.mockClear();
  fast.complete.mockClear();
  const run = (input = request) => router.complete(input, AbortSignal.timeout(1000));
  return { router, observation, slow, fast, pending, run, registry, advance: (ms: number) => { now += ms; } };
}

it('never switches a healthy pinned session to a faster provider mid-session', async () => {
  const f = await fixture();
  const sessionReq = { ...request, sessionId: 'sess-stay-pinned' };
  for (let i = 0; i < 6; i++) {
    const turn = {
      ...sessionReq,
      messages: [
        ...sessionReq.messages,
        { role: 'user', content: `follow up ${i}` }
      ]
    };
    expect((await f.run(turn)).text).toBe('slow');
  }
  expect(f.slow.complete).toHaveBeenCalledTimes(6);
  expect(f.fast.complete).not.toHaveBeenCalled();
});

it('switches a pinned session only on failure, quota, or unavailability and carries the handoff', async () => {
  const f = await fixture();
  const sessionReq = { ...request, sessionId: 'sess-failover' };
  expect((await f.run(sessionReq)).text).toBe('slow');

  // Turn 2: slow provider hits quota before stream commit -> fails over cleanly to fast.
  f.slow.complete.mockRejectedValueOnce(new SourceError('quota', 'quota exhausted', 120));
  const turn2 = {
    ...sessionReq,
    messages: [...sessionReq.messages, { role: 'assistant', content: 'slow' }, { role: 'user', content: 'Second turn prompt.' }]
  };
  expect((await f.run(turn2)).text).toBe('fast');
  expect(f.fast.complete).toHaveBeenCalledOnce();
  const input = f.fast.complete.mock.calls[0]![0] as ModelRequest;
  expect(input.handoffPrompt).toBe('Second turn prompt.');
  expect(input.messages).toEqual(turn2.messages);

  // Turn 3: now pinned to fast even after slow recovers.
  f.advance(121_000);
  const turn3 = { ...turn2, messages: [...turn2.messages, { role: 'user', content: 'Third turn prompt.' }] };
  expect((await f.run(turn3)).text).toBe('fast');
  expect(f.fast.complete).toHaveBeenCalledTimes(2);
});

it('keeps the exact approved payload when failing over to a scoped provider', async () => {
  const f = await fixture();
  const approved = { ...request, sessionId: 'sess-scoped', publicContext: true as const };
  f.fast.acceptsRequest = input => input.publicContext === true;
  expect((await f.run(approved)).text).toBe('slow');
  f.slow.complete.mockRejectedValueOnce(new SourceError('upstream', 'down'));
  expect((await f.run(approved)).text).toBe('fast');
  expect(f.fast.complete.mock.calls[0]![0]).toEqual(approved);
});

it('honors an explicit source without replacing the automatic session binding', async () => {
  const f = await fixture();
  const auto = { ...request, sessionId: 'sess-explicit' };
  expect((await f.run(auto)).text).toBe('slow');
  expect((await f.run({ ...auto, model: f.fast.id })).text).toBe('fast');
  expect((await f.run(auto)).text).toBe('slow');
  expect(f.fast.complete).toHaveBeenCalledOnce();
});

it('switches after idle expiry or on a new session ID', async () => {
  let draw = 0;
  const f = await fixture({ random: () => draw });
  expect((await f.run({ ...request, sessionId: 'sess-a' })).text).toBe('slow');

  // A new session draws fresh.
  draw = 0.99;
  expect((await f.run({ ...request, sessionId: 'sess-b' })).text).toBe('fast');

  // Original session stays pinned before idle expiry.
  f.advance(SESSION_IDLE_TTL_MS - 1000);
  expect((await f.run({ ...request, sessionId: 'sess-a' })).text).toBe('slow');

  // After idle expiry, original session expires and draws fresh.
  f.advance(SESSION_IDLE_TTL_MS + 1);
  expect((await f.run({ ...request, sessionId: 'sess-a' })).text).toBe('fast');
});

it('preserves an in-flight bound request and rejects an overlapping request for the same session', async () => {
  const f = await fixture();
  const sessionReq = { ...request, sessionId: 'sess-overlap' };
  await f.run(sessionReq);
  let finish!: () => void;
  f.slow.complete.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ text: 'finished' }); }));
  const pending = f.run(sessionReq);
  await vi.waitFor(() => expect(f.slow.complete).toHaveBeenCalledTimes(2));
  await expect(f.run(sessionReq)).rejects.toMatchObject({
    code: 'task_busy', retryAfter: 1, diagnostics: { failureReason: 'task_busy' }
  });
  expect(f.fast.complete).not.toHaveBeenCalled();
  finish();
  expect((await pending).text).toBe('finished');
});
