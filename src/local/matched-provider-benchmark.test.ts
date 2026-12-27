import { describe, expect, it, vi } from 'vitest';
import { arms, runWindow, schedule, summarize } from '../../scripts/matched-provider-benchmark.mjs';

const config = {
  seed: 56, directModel: 'direct', routerModel: 'deepseek/model', routerProvider: 'Example',
  upstream: 'example', leader: 'leader', pinnedSource: 'pin', adapter: 'a'.repeat(64),
  ports: { auto: 11001, pinned: 11002, excluded: 11003 }, matchedSettings: true, matchingBuild: true,
  leaderDisabled: true, sameEndpointAccountTier: true, isolated: true,
  build: 'model', pricingId: 'prices', settingsId: 'settings', directResponseModel: 'resolved'
};
const reserve = () => true;
type Meta = { arm: string };
function answer(arm: string, override = {}) {
  const frame = {
    model: arm === 'openrouter' ? config.routerModel : 'resolved', provider: 'Example',
    choices: [{ index: 0, delta: { content: 'sensitive' }, finish_reason: 'stop' }], ...override
  };
  return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream', 'x-grunt-model': 'resolved',
      'x-grunt-adapter-sha256': config.adapter, 'x-grunt-source': 'pin' }
  });
}
describe('matched coding benchmark', () => {
  it('uses a repeatable balanced order with adjacent alternating pairs', () => {
    const plan = schedule(config.seed);
    expect(plan).toEqual(schedule(config.seed));
    expect(plan).not.toEqual(schedule(124));
    expect(plan.flat()).toHaveLength(30);
    let direction = 0;
    for (const { order } of plan.flat()) {
      expect([...order].sort()).toEqual([...arms].sort());
      const gap = order.indexOf('direct') - order.indexOf('pinned');
      expect(Math.abs(gap)).toBe(1);
      expect(gap).not.toBe(direction);
      direction = gap;
    }
  });

  it('requires isolated endpoints, matching build and authorization before any request', async () => {
    const send = vi.fn();
    await expect(runWindow({ ...config, ports: { ...config.ports, auto: 11003 } }, 0, { reserve, send })).rejects.toThrow('isolated');
    await expect(runWindow({ ...config, matchingBuild: false }, 0, { reserve, send })).rejects.toThrow('conditions');
    await expect(runWindow(config, 0, { reserve: () => false, send })).rejects.toThrow('reservation');
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['excluded', 'pinned', 'direct', 'openrouter'])('rejects a mixed-up %s arm', async wrong => {
    const send = ({ arm }: Meta) => {
      if (arm !== wrong) return answer(arm);
      const response = answer(arm, { model: arm === 'openrouter' ? config.routerModel : 'unexpected', provider: 'Wrong' });
      response.headers.set('x-grunt-source', 'leader');
      return response;
    };
    await expect(runWindow(config, 0, { reserve, send })).rejects.toThrow(/leader|mismatch/);
  });

  it.each([429, 'stream'])('halts without retry on quota %s', async mode => {
    const send = vi.fn(() => mode === 429 ? new Response('private', { status: 429 }) : answer('auto', { error: { code: 429 } }));
    const onHold = vi.fn();
    await expect(runWindow(config, 0, { send, reserve, onHold })).rejects.toThrow('429');
    expect(send).toHaveBeenCalledTimes(1);
    expect(onHold).toHaveBeenCalledOnce();
    expect(onHold.mock.calls[0]?.[0].results[0].limits).toBe(1);
  });

  it('keeps failures and missing costs, checks native requests and rejects unmatched comparisons', async () => {
    const requests: { arm: string; body: Record<string, unknown> }[] = [];
    const send = ({ arm }: Meta, _url: string, init: RequestInit) => {
      requests.push({ arm, body: JSON.parse(String(init.body)) });
      return answer(arm);
    };
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(await runWindow(config, i, { reserve, send }));
    expect(requests).toHaveLength(150);
    for (const { arm, body } of requests) {
      expect(body.messages).toEqual([{ role: 'user', content: expect.any(String) }]);
      expect(body.tools).toHaveLength(3);
      if (arm === 'openrouter') expect(body.provider).toEqual({ only: ['example'], require_parameters: true, allow_fallbacks: false });
      else expect(body.provider).toBeUndefined();
    }
    const report = summarize(runs);
    expect(report.byArm.auto).toMatchObject({ failures: 30, verifiedPerHour: 0, completion: 0, usdPerVerified: null, inputTokens: null });
    expect(report.pairedMinusDirect.auto.completion).toEqual({ lower95: 0, upper95: 0, estimate: 0 });
    expect(JSON.stringify(runs)).not.toContain('sensitive');
    expect(() => summarize(runs.slice(0, 2))).toThrow('Incomplete');
    runs[1].blocks[0].results.reverse();
    expect(() => summarize(runs)).toThrow('Unmatched');
  });
});
