import { KILO_FIXTURE_MODEL, legacyKiloRegistry } from './fixtures/kilo-registry.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createClient } from '@libsql/client';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { historicalRegistry } from './fixtures/declarative-transport.js';
import type { DeclarativeAdapter } from '../registry.js';
import { declarativeDataSharingPolicy, recordDataSharingConsent } from './data-sharing.js';
import { DeclarativeApi } from './declarative-api.js';
import { DiagnosticsStore } from './diagnostics.js';
import { sanitizeDiagnosticEvent, withDiagnosticContext } from './diagnostic-types.js';
import { FreeApi } from './free-api.js';
import { Kilo, KILO_ORIGIN } from './kilo.js';
import { readOpenAiStream } from './openai-stream.js';
import { selectedReply } from './selected-chat.js';
import { extractCachedInputTokens, truncatedCompletion, validCachedInputTokens } from './source-contract.js';
import type { Completion, ModelRequest, Source } from './source-contract.js';
import { SourceStatus } from './source-status.js';
import { UI_CLIENT_JS, renderStaticSnapshotHtml } from './ui-assets.js';
import { CACHE_LOW_SAMPLE_TOKENS } from './ui-format.js';
import { collectUiSnapshot } from './ui-data.js';

const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map(close => close()));
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const sseBody = (frames: unknown[]) =>
  frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';

const sseResponse = (frames: unknown[]) =>
  new Response(sseBody(frames), { headers: { 'Content-Type': 'text/event-stream' } });

const baseRequest = (model: string, extra: Partial<ModelRequest> = {}): ModelRequest => ({
  model,
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
  cwd: tmpdir(),
  stream: false,
  ...extra
});

const sampleTool = {
  type: 'function' as const,
  function: {
    name: 'echo',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false }
  }
};

const sampleCall = { id: 'call_cache_1', type: 'function' as const, function: { name: 'echo', arguments: '{"value":"ok"}' } };

describe('extractCachedInputTokens & truncatedCompletion', () => {
  it('extracts OpenAI Chat, OpenAI Responses, and DeepSeek aliases without ever summing duplicates', () => {
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: 420 } }, 1000)).toBe(420);
    expect(extractCachedInputTokens({ input_tokens_details: { cached_tokens: 310 } }, 1000)).toBe(310);
    expect(extractCachedInputTokens({ prompt_cache_hit_tokens: 250 }, 1000)).toBe(250);
    // Agreeing aliases resolve once without summing.
    expect(extractCachedInputTokens({
      prompt_tokens_details: { cached_tokens: 250 },
      prompt_cache_hit_tokens: 250
    }, 1000)).toBe(250);
    // Preserves measured zero (including when inputTokens is 0).
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: 0 } }, 1000)).toBe(0);
    expect(extractCachedInputTokens({ prompt_cache_hit_tokens: 0 }, 0)).toBe(0);
    // Null secondary alias does not invalidate a measured primary alias.
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: 80 }, prompt_cache_hit_tokens: null }, 100)).toBe(80);
  });

  it('omits missing, non-integer, negative, contradictory, or over-total cache readings', () => {
    expect(extractCachedInputTokens(undefined, 100)).toBeUndefined();
    expect(extractCachedInputTokens({}, 100)).toBeUndefined();
    expect(extractCachedInputTokens({ prompt_tokens_details: {} }, 100)).toBeUndefined();
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: -1 } }, 100)).toBeUndefined();
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: 12.5 } }, 100)).toBeUndefined();
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: '12' } }, 100)).toBeUndefined();
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: Number.NaN } }, 100)).toBeUndefined();
    expect(extractCachedInputTokens({ prompt_tokens_details: { cached_tokens: 101 } }, 100)).toBeUndefined();
    // Contradictory aliases are rejected as unknown.
    expect(extractCachedInputTokens({
      prompt_tokens_details: { cached_tokens: 250 },
      prompt_cache_hit_tokens: 200
    }, 1000)).toBeUndefined();
    expect(extractCachedInputTokens({
      prompt_tokens_details: { cached_tokens: 250 },
      input_tokens_details: { cached_tokens: -1 }
    }, 1000)).toBeUndefined();
    expect(validCachedInputTokens(50, 40)).toBeUndefined();
    expect(validCachedInputTokens(0, 0)).toBe(0);
  });

  it('threads valid cachedInputTokens through truncatedCompletion and omits invalid values', () => {
    const ok = truncatedCompletion('partial', {
      prompt_tokens: 500,
      completion_tokens: 64,
      prompt_tokens_details: { cached_tokens: 400 }
    }, 'length', { servedModel: 'm', free: true });
    expect(ok).toEqual({ servedModel: 'm', free: true, text: 'partial', finishReason: 'length', inputTokens: 500, cachedInputTokens: 400, outputTokens: 64 });

    const over = truncatedCompletion('partial', {
      prompt_tokens: 500,
      completion_tokens: 64,
      prompt_cache_hit_tokens: 600
    });
    expect(over).toEqual({ text: 'partial', finishReason: 'length', inputTokens: 500, outputTokens: 64 });
    expect(over).not.toHaveProperty('cachedInputTokens');
  });
});

describe('adapter SSE/JSON parity, usage-only frames, tool calls, and truncation', () => {
  it.each([
    ['OpenAI Chat', { prompt_tokens: 1000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 700 } }, 700],
    ['OpenAI Responses', { prompt_tokens: 1000, completion_tokens: 40, input_tokens_details: { cached_tokens: 650 } }, 650],
    ['DeepSeek', { prompt_tokens: 1000, completion_tokens: 40, prompt_cache_hit_tokens: 800 }, 800],
    ['measured zero', { prompt_tokens: 1000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } }, 0],
    ['over-total omitted', { prompt_tokens: 1000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 1200 } }, undefined]
  ])('readOpenAiStream handles %s usage on final usage-only SSE frames (choices:[] and omitted choices)', async (_label, usage, expectedCached) => {
    for (const finalFrame of [{ choices: [], usage }, { usage }]) {
      const reply = await readOpenAiStream(sseResponse([
        { model: 'test-model', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        finalFrame,
        { choices: [], usage: {} }
      ]), 'test-model', AbortSignal.timeout(2000));
      expect(reply.inputTokens).toBe(1000);
      expect(reply.outputTokens).toBe(40);
      if (expectedCached === undefined) expect(reply).not.toHaveProperty('cachedInputTokens');
      else expect(reply.cachedInputTokens).toBe(expectedCached);
    }
  });

  it('readOpenAiStream threads cachedInputTokens on length-truncated and tool-call streams', async () => {
    const truncated = await readOpenAiStream(sseResponse([
      { model: 'm', choices: [{ index: 0, delta: { content: 'cut' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
      { choices: [], usage: { prompt_tokens: 200, completion_tokens: 10, prompt_cache_hit_tokens: 150 } }
    ]), 'm', AbortSignal.timeout(2000));
    expect(truncated).toEqual({ text: 'cut', finishReason: 'length', inputTokens: 200, cachedInputTokens: 150, outputTokens: 10 });

    const toolReply = await readOpenAiStream(sseResponse([
      { model: 'm', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: sampleCall.id, type: 'function', function: { name: 'echo', arguments: '{"value":"ok"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 300, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 240 } } }
    ]), 'm', AbortSignal.timeout(2000));
    expect(toolReply).toEqual({ text: '', calls: [sampleCall], inputTokens: 300, cachedInputTokens: 240, outputTokens: 15 });
  });

  it('FreeApi has SSE/JSON parity for cachedInputTokens across normal, tool-call, and truncated replies', async () => {
    const grant = { base_url: 'https://free.test', token: 'synthetic-token' };
    const usage = { prompt_tokens: 800, completion_tokens: 25, prompt_cache_hit_tokens: 600 };

    const jsonSource = new FreeApi('zro', {
      loadGrant: async () => grant,
      fetcher: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'hi' } }], usage })
    });
    const sseSource = new FreeApi('zro', {
      loadGrant: async () => grant,
      fetcher: async () => sseResponse([
        { choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { choices: [], usage }
      ])
    });
    closers.push(() => jsonSource.close(), () => sseSource.close());

    const jsonReply = await jsonSource.complete(baseRequest('zro'), AbortSignal.timeout(2000));
    const sseReply = await sseSource.complete(baseRequest('zro'), AbortSignal.timeout(2000));
    expect(jsonReply).toEqual({ text: 'hi', inputTokens: 800, cachedInputTokens: 600, outputTokens: 25 });
    expect(sseReply).toEqual(jsonReply);

    const cutSource = new FreeApi('zro', {
      loadGrant: async () => grant,
      fetcher: async () => sseResponse([
        { choices: [{ index: 0, delta: { content: 'part' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
        { choices: [], usage }
      ])
    });
    closers.push(() => cutSource.close());
    await expect(cutSource.complete(baseRequest('zro'), AbortSignal.timeout(2000)))
      .resolves.toEqual({ text: 'part', finishReason: 'length', inputTokens: 800, cachedInputTokens: 600, outputTokens: 25 });
  });

  it('DeclarativeApi has SSE/JSON parity for cachedInputTokens', async () => {
    const dir = await makeTempDir('grunt-decl-cache-');
    const base = historicalRegistry().adapters.find((a): a is DeclarativeAdapter => a.id === 'orcarouter' && 'declarative' in a);
    if (!base) throw new Error('Expected declarative orcarouter adapter');
    const { compatibleApi: _unused, ...directDeclarative } = base.declarative;
    const adapter: DeclarativeAdapter = {
      ...base,
      declarative: {
        ...directDeclarative,
        stream: true,
        streamFallback: true
      }
    };
    await recordDataSharingConsent(dir, [adapter.id], [declarativeDataSharingPolicy(adapter)]);
    const grant = { base_url: adapter.declarative.baseUrl, token: 'synthetic-token' };
    const usage = { prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 350 } };
    const model = 'deepseek/deepseek-v4.1-flash-free';
    const catalogRow = {
      id: model,
      context_length: 200000,
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['tools', 'max_tokens']
    };

    const make = (response: () => Response) => {
      const api = new DeclarativeApi(adapter.id, {
        directory: dir,
        loadGrant: async () => grant,
        adapter: () => adapter, registry: historicalRegistry,
        fetcher: async url => String(url).endsWith(adapter.declarative.modelsEndpoint)
          ? Response.json({ data: [catalogRow] })
          : response()
      });
      closers.push(() => api.close());
      return api;
    };

    const jsonReply = await make(() => Response.json({
      model,
      choices: [{ finish_reason: 'stop', message: { content: 'hello' } }],
      usage
    })).complete(baseRequest(adapter.id), AbortSignal.timeout(2000));

    const sseReply = await make(() => sseResponse([
      { model, choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage }
    ])).complete(baseRequest(adapter.id), AbortSignal.timeout(2000));

    expect(jsonReply).toEqual({ servedModel: model, free: true, text: 'hello', inputTokens: 500, cachedInputTokens: 350, outputTokens: 20 });
    expect(sseReply).toEqual(jsonReply);

    const cutJson = await make(() => Response.json({
      model,
      choices: [{ finish_reason: 'length', message: { content: 'part' } }],
      usage
    })).complete(baseRequest(adapter.id), AbortSignal.timeout(2000));
    expect(cutJson).toEqual({ servedModel: model, free: true, text: 'part', finishReason: 'length', inputTokens: 500, cachedInputTokens: 350, outputTokens: 20 });
  });

  it('Kilo has SSE/JSON parity for cachedInputTokens across text, tool-call, and truncated replies', async () => {
    const dir = await makeTempDir('grunt-kilo-cache-');
    await recordDataSharingConsent(dir, ['kilo']);
    const catalogRow = {
      id: KILO_FIXTURE_MODEL,
      isFree: true,
      context_length: 200000,
      pricing: { prompt: '0', completion: '0' },
      supported_parameters: ['tools', 'max_tokens']
    };
    const zeroCostUsage = (extra: Record<string, unknown> = {}) => ({
      prompt_tokens: 900,
      completion_tokens: 30,
      cost: 0,
      cost_details: { upstream_inference_cost: 0, upstream_inference_prompt_cost: 0, upstream_inference_completions_cost: 0 },
      ...extra
    });
    const runKilo = async (infer: () => Response, req = baseRequest('kilo')) => {
      const kilo = new Kilo({
        registry: () => legacyKiloRegistry,
        directory: dir,
        anonymous: () => true,
        fetcher: async url => String(url).startsWith(`${KILO_ORIGIN}/models`)
          ? Response.json({ data: [catalogRow] })
          : infer()
      });
      closers.push(() => kilo.close());
      return kilo.complete(req, AbortSignal.timeout(2000));
    };

    const usage = zeroCostUsage({ prompt_tokens_details: { cached_tokens: 720 } });
    const jsonReply = await runKilo(() => Response.json({
      model: KILO_FIXTURE_MODEL,
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }],
      usage
    }));
    const sseReply = await runKilo(() => sseResponse([
      { model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { content: 'done' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage }
    ]));
    expect(jsonReply).toEqual({ servedModel: KILO_FIXTURE_MODEL, free: true, text: 'done', inputTokens: 900, cachedInputTokens: 720, outputTokens: 30 });
    expect(sseReply).toEqual(jsonReply);

    const toolSse = await runKilo(() => sseResponse([
      { model: KILO_FIXTURE_MODEL, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: sampleCall.id, type: 'function', function: { name: 'echo', arguments: '{"value":"ok"}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: zeroCostUsage({ prompt_cache_hit_tokens: 0 }) }
    ]), baseRequest('kilo', { tools: [sampleTool] }));
    expect(toolSse).toEqual({ servedModel: KILO_FIXTURE_MODEL, free: true, text: '', calls: [sampleCall], inputTokens: 900, cachedInputTokens: 0, outputTokens: 30 });

    const cutJson = await runKilo(() => Response.json({
      model: KILO_FIXTURE_MODEL,
      choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'cut' } }],
      usage
    }));
    expect(cutJson).toEqual({ servedModel: KILO_FIXTURE_MODEL, free: true, text: 'cut', finishReason: 'length', inputTokens: 900, cachedInputTokens: 720, outputTokens: 30 });
  });

  it('selectedReply extracts cachedInputTokens on normal, tool-call, and truncated completions', () => {
    const req = baseRequest('vikey', { tools: [sampleTool] });
    expect(selectedReply('vikey', {
      model: 'deepseek-v4.1-flash',
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
      usage: { prompt_tokens: 400, completion_tokens: 10, prompt_cache_hit_tokens: 300 }
    }, req, () => true)).toEqual({ text: 'ok', inputTokens: 400, cachedInputTokens: 300, outputTokens: 10 });

    expect(selectedReply('vikey', {
      model: 'deepseek-v4.1-flash',
      choices: [{ finish_reason: 'length', message: { content: 'cut' } }],
      usage: { prompt_tokens: 400, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 250 } }
    }, req, () => true)).toEqual({ text: 'cut', finishReason: 'length', inputTokens: 400, cachedInputTokens: 250, outputTokens: 10 });
  });

  it('selectedReply classifies malformed tool-call JSON as an upstream failure', () => {
    const request = baseRequest('vikey', { tools: [sampleTool] });
    expect(() => selectedReply('vikey', { model: 'deepseek-v4.1-flash', choices: [{ finish_reason: 'tool_calls', message: {
      content: '', tool_calls: [{ ...sampleCall, function: { ...sampleCall.function, arguments: '{' } }]
    } }] }, request, () => true)).toThrowError(expect.objectContaining({ code: 'upstream' }));
  });

  it('accepts text replies without compiling unsupported tool schema dialects', () => {
    const request = baseRequest('vikey', { tools: [{ ...sampleTool, function: { ...sampleTool.function,
      parameters: { ...sampleTool.function.parameters, $schema: 'https://json-schema.org/draft/2099-01/schema' }
    } }] });
    expect(selectedReply('vikey', { model: 'deepseek-v4.1-flash', choices: [{ finish_reason: 'stop', message: { content: 'plain answer' } }] }, request, () => true)).toMatchObject({ text: 'plain answer' });
  });
});

describe('matched-denominator diagnostics, legacy SQLite rows, and dashboard coverage', () => {
  it('allowlists cachedInputTokens only on attempt.finish and enforces non-negative <= inputTokens', () => {
    const base = { version: 1, id: randomUUID(), requestId: randomUUID(), at: 1795363201000, kind: 'user', source: 'kilo', outcome: 'passed' } as const;
    expect(sanitizeDiagnosticEvent({ ...base, type: 'attempt.finish', inputTokens: 100, cachedInputTokens: 80 })).toMatchObject({ inputTokens: 100, cachedInputTokens: 80 });
    expect(sanitizeDiagnosticEvent({ ...base, type: 'attempt.finish', inputTokens: 100, cachedInputTokens: 0 })).toMatchObject({ inputTokens: 100, cachedInputTokens: 0 });
    expect(sanitizeDiagnosticEvent({ ...base, type: 'attempt.finish', inputTokens: 100, cachedInputTokens: 101 })).not.toHaveProperty('cachedInputTokens');
    expect(sanitizeDiagnosticEvent({ ...base, type: 'attempt.finish', inputTokens: 100, cachedInputTokens: -1 })).not.toHaveProperty('cachedInputTokens');
    expect(sanitizeDiagnosticEvent({ ...base, type: 'request.finish', inputTokens: 100, cachedInputTokens: 80 })).not.toHaveProperty('cachedInputTokens');
  });

  it('aggregates paired cached/uncached totals without mislabeling unmeasured input as uncached, and upgrades legacy SQLite buckets safely on read + upsert', async () => {
    const dir = await makeTempDir('grunt-cache-metrics-');
    const start = 1795363200000;
    const hour = Math.floor(start / 3600000) * 3600000;
    const store = await DiagnosticsStore.open({ directory: dir, now: () => start + 10000 });
    closers.push(() => store.close());

    // Insert pre-upgrade legacy SQLite buckets (1 attempt.finish with 2 historical attempts and 1M gross input, plus 1 request.finish).
    const rawDb = createClient({ url: pathToFileURL(join(dir, 'diagnostics.db')).href });
    const legacyAttemptDims = { type: 'attempt.finish', kind: 'user', source: 'tokenharbor', outcome: 'passed' };
    const legacyRequestDims = { type: 'request.finish', kind: 'user', source: 'tokenharbor', outcome: 'passed' };
    await rawDb.execute({
      sql: 'INSERT INTO diagnostic_metric_hours(hour,series,data) VALUES(?,?,?)',
      args: [hour, JSON.stringify(legacyAttemptDims), JSON.stringify({
        hour, dimensions: legacyAttemptDims, count: 2, durationCount: 0, durationSumMs: 0, durationMaxMs: 0,
        durationHistogram: Array.from({ length: 18 }, () => 0),
        inputTokens: 1_000_000, outputTokens: 2000, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 2
      })]
    });
    await rawDb.execute({
      sql: 'INSERT INTO diagnostic_metric_hours(hour,series,data) VALUES(?,?,?)',
      args: [hour, JSON.stringify(legacyRequestDims), JSON.stringify({
        hour, dimensions: legacyRequestDims, count: 2, durationCount: 0, durationSumMs: 0, durationMaxMs: 0,
        durationHistogram: Array.from({ length: 18 }, () => 0),
        inputTokens: 0, outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 0
      })]
    });
    rawDb.close();

    // Reading legacy buckets before any new writes treats all 2 legacy attempts as unknownCachedInput and 0 uncached.
    const before = await store.metrics({ since: hour, until: start + 10000 });
    const legacyAttempt = before.buckets.find(b => b.dimensions.type === 'attempt.finish')!;
    const legacyRequest = before.buckets.find(b => b.dimensions.type === 'request.finish')!;
    expect(legacyAttempt).toMatchObject({ inputTokens: 1_000_000, cachedInputTokens: 0, uncachedInputTokens: 0, unknownCachedInput: 2 });
    expect(legacyRequest).toMatchObject({ cachedInputTokens: 0, uncachedInputTokens: 0, unknownCachedInput: 0 });

    // Record mixed attempts into the SAME hour via SourceStatus:
    // 1) paired cached hit (1000 input, 1000 cached -> 1000 cached, 0 uncached)
    // 2) paired measured 0 cache hit (500 input, 0 cached -> 0 cached, 500 uncached)
    // 3) unmeasured cache (200000 input, no cachedInputTokens -> unknownCachedInput +1, never counted as uncached!)
    const status = new SourceStatus(['tokenharbor'], () => start + 1000);
    status.setDiagnostics(store);
    const runAttempt = async (reply: Completion) => {
      const src: Source = { id: 'tokenharbor', available: async () => true, complete: async () => reply };
      await withDiagnosticContext({ requestId: randomUUID(), kind: 'user' }, () => status.complete(src, baseRequest('tokenharbor'), AbortSignal.timeout(2000)));
    };
    await runAttempt({ text: 'a', inputTokens: 1000, cachedInputTokens: 1000, outputTokens: 10 });
    await runAttempt({ text: 'b', inputTokens: 500, cachedInputTokens: 0, outputTokens: 10 });
    await runAttempt({ text: 'c', inputTokens: 200_000, outputTokens: 10 });
    await store.flush();

    const after = await store.metrics({ since: hour, until: start + 10000 });
    const merged = after.buckets.find(b => b.dimensions.type === 'attempt.finish')!;
    expect(merged).toMatchObject({
      count: 5,
      inputTokens: 1_201_500,
      cachedInputTokens: 1000,
      uncachedInputTokens: 500,
      unknownCachedInput: 3
    });

    // Summary over raw events computes the exact same matched-denominator split for the 3 live attempts.
    const summary = await store.summary({ since: start });
    expect(summary.attempts).toMatchObject({
      total: 3,
      inputTokens: 201_500,
      cachedInputTokens: 1000,
      uncachedInputTokens: 500,
      unknownCachedInput: 1
    });
    expect(summary.providers[0]).toMatchObject({
      source: 'tokenharbor',
      inputTokens: 201_500,
      cachedInputTokens: 1000,
      uncachedInputTokens: 500,
      unknownCachedInput: 1
    });
  });

  it('surfaces matched-denominator cached vs uncached split and coverage in UiSnapshot and static HTML, with safe legacy fallback', async () => {
    const now = Date.UTC(2026, 10, 27, 12, 0, 0);
    const hour = Math.floor(now / 3600000) * 3600000;
    const statusPayload = {
      version: 1,
      updatedAt: now,
      activeRequests: 0,
      sources: [
        { id: 'tokenharbor', state: 'ready', active: 0, routable: true },
        { id: 'runcrate', state: 'ready', active: 0, routable: true }
      ]
    };
    const observePayload = {
      version: 1,
      observedAt: now,
      daemon: { version: '0.10.36', uptimeMs: 1000, readiness: 'ready', config: { host: '127.0.0.1', port: 8788 } },
      diagnostics: { historyAvailable: true, health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }, losses: null },
      inFlight: [],
      completed: [],
      routes: []
    };
    const makeFetcher = (buckets: unknown[], summary?: unknown): typeof fetch => async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/v1/status')) return Response.json(statusPayload);
      if (url.includes('/v1/observe')) return Response.json(observePayload);
      if (url.includes('/v1/diagnostics/metrics')) {
        return Response.json({
          version: 1,
          streamId: '00000000-0000-4000-8000-000000000009',
          window: { since: now - 86400000, until: now, alignedSince: hour - 86400000, alignedUntil: hour + 3600000 },
          coverage: { startedAt: hour - 86400000, retainedFrom: hour - 86400000, deduplicationFloor: 0, droppedLateEvents: 0, overflowEvents: 0, available: true, droppedEvents: 0, persistentDroppedEvents: 0 },
          ingestionHealth: { enabled: true, available: true, queued: 0, droppedEvents: 0 },
          histogram: { upperBoundsMs: [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000, 180000, 600000, 3600000], overflowBucket: true, cumulative: false },
          buckets,
          limits: { retentionDays: 30, maxRows: 50000, maxSeriesPerHour: 256, maxSeenEventIds: 200000 }
        });
      }
      if (url.includes('/v1/diagnostics/summary') && summary) return Response.json(summary);
      return new Response('Not found', { status: 404 });
    };

    const snap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: makeFetcher([
        {
          hour,
          dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
          count: 4, durationCount: 4, durationSumMs: 4000, durationMaxMs: 1200,
          durationHistogram: Array.from({ length: 18 }, () => 0),
          inputTokens: 1_002_000, cachedInputTokens: 1500, uncachedInputTokens: 500,
          outputTokens: 1000, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 2, unknownOutput: 0, unknownReasoning: 4
        },
        {
          hour,
          dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'runcrate' },
          count: 3, durationCount: 3, durationSumMs: 3000, durationMaxMs: 1000,
          durationHistogram: Array.from({ length: 18 }, () => 0),
          inputTokens: 500_000, cachedInputTokens: 0, uncachedInputTokens: 0,
          outputTokens: 500, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 3, unknownOutput: 0, unknownReasoning: 3
        }
      ])
    });

    // Matched denominator is 1500 / (1500 + 500) = 75.0% across 2/7 attempts, NEVER 1500 / 1,502,000!
    expect(snap.totals).toMatchObject({ input: 1_502_000, cachedInput: 1500, uncachedInput: 500, unknownCachedInput: 5, attempts: 7 });
    const html = renderStaticSnapshotHtml(snap);
    expect(html).toContain('75.0% cache hit');
    expect(html).toContain('1,500 / 2,000 measured');
    expect(html).toContain('2/7 attempts reported cache · 1.50M older/unreported');
    expect(html).toContain('75% hit');
    expect(html).toContain('1,500 / 2,000 measured (2/4 att)');
    expect(html).toContain('Cache unreported (0/3 att)');
    expect(html).not.toContain('<script');

    // Legacy daemon buckets lacking cached fields preserve unknownCachedInput = count when summary also lacks cached fields.
    const legacySnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: makeFetcher([
        {
          hour,
          dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
          count: 3, durationCount: 3, durationSumMs: 3000, durationMaxMs: 1000,
          durationHistogram: Array.from({ length: 18 }, () => 0),
          inputTokens: 500_000, outputTokens: 1000, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 3
        }
      ], {
        streamId: null, window: { since: now - 86400000, until: now },
        requests: { total: 3, succeeded: 3, failed: 0, cancelled: 0 },
        attempts: { total: 3, succeeded: 3, failed: 0, cancelled: 0, inputTokens: 500_000, outputTokens: 1000, reasoningTokens: 0, unknownInput: 0, unknownOutput: 0, unknownReasoning: 3 },
        providers: [], health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }
      })
    });
    expect(legacySnap.totals).toMatchObject({ input: 500_000, cachedInput: 0, uncachedInput: 0, unknownCachedInput: 3, attempts: 3 });

    // Differing populations: hourly buckets span the full aligned hour (3 tokenharbor + 2 runcrate = 5),
    // while raw summary retains only 1 measured tokenharbor attempt + all 2 runcrate attempts (3 total).
    // Mismatched populations (tokenharbor and overall) must stay unknown instead of claiming 3/3 or 5/5.
    // Also check a summary with all five attempts but stale input totals after delayed usage.
    // Matching overall counts are insufficient when a different provider supplied some attempts.
    for (const { summaryAttempts, summaryInput, summarySource } of [
      { summaryAttempts: 3, summaryInput: 3000, summarySource: 'tokenharbor' },
      { summaryAttempts: 5, summaryInput: 3000, summarySource: 'tokenharbor' },
      { summaryAttempts: 5, summaryInput: 5000, summarySource: 'other' }
    ]) {
      const differingSnap = await collectUiSnapshot({
        daemonPort: 8788,
        window: '24h',
        now: () => now,
        fetcher: makeFetcher([
          {
            hour,
            dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
            count: 3, durationCount: 3, durationSumMs: 3000, durationMaxMs: 1000,
            durationHistogram: Array.from({ length: 18 }, () => 0),
            inputTokens: 3000, outputTokens: 300, unknownInput: 0, unknownOutput: 0
          },
          {
            hour,
            dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'runcrate' },
            count: 2, durationCount: 2, durationSumMs: 2000, durationMaxMs: 1000,
            durationHistogram: Array.from({ length: 18 }, () => 0),
            inputTokens: 2000, outputTokens: 200, unknownInput: 0, unknownOutput: 0
          }
        ], {
          streamId: null, window: { since: now - 86400000, until: now },
          requests: { total: summaryAttempts, succeeded: summaryAttempts, failed: 0, cancelled: 0 },
          attempts: {
            total: summaryAttempts, succeeded: summaryAttempts, failed: 0, cancelled: 0,
            inputTokens: summaryInput, cachedInputTokens: 2300, uncachedInputTokens: summaryInput - 2300,
            outputTokens: 300, reasoningTokens: 30,
            unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
          },
          providers: [
            {
              source: summarySource, total: summaryAttempts - 2, succeeded: summaryAttempts - 2, failed: 0, cancelled: 0,
              inputTokens: summaryInput - 2000, cachedInputTokens: 800, uncachedInputTokens: summaryInput - 2800,
              outputTokens: 100, reasoningTokens: 10,
              unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
            },
            {
              source: 'runcrate', total: 2, succeeded: 2, failed: 0, cancelled: 0,
              inputTokens: 2000, cachedInputTokens: 1500, uncachedInputTokens: 500,
              outputTokens: 200, reasoningTokens: 20,
              unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 0
            }
          ],
          health: { enabled: true, available: true, queued: 0, droppedEvents: 0 }
        })
      });
      expect(differingSnap.totals).toMatchObject({ attempts: 5, input: 5000, cachedInput: 0, uncachedInput: 0, unknownCachedInput: 5, reasoning: 0, unknownReasoning: 5 });
      expect(differingSnap.routes.find(r => r.id === 'tokenharbor')?.tokens).toMatchObject({ attempts: 3, input: 3000, cachedInput: 0, uncachedInput: 0, unknownCachedInput: 3, reasoning: 0, unknownReasoning: 3 });
      expect(differingSnap.routes.find(r => r.id === 'runcrate')?.tokens).toMatchObject({ attempts: 2, input: 2000, cachedInput: 1500, uncachedInput: 500, unknownCachedInput: 0, reasoning: 20, unknownReasoning: 0 });
      const differingHtml = renderStaticSnapshotHtml(differingSnap);
      expect(differingHtml).toContain('Cache split unreported (0/5 attempts)');
      expect(differingHtml).toContain('Cache unreported (0/3 att)');
      expect(differingHtml).toContain('75% hit');
      expect(differingHtml).toContain('1,500 / 2,000 measured (2/2 att)');
    }

    // Low-sample guard: measured input tokens below CACHE_LOW_SAMPLE_TOKENS (1000) renders Low sample with raw counts instead of 0%,
    // including 0/148 probe traffic and 0/0 measured input edge cases.
    expect(CACHE_LOW_SAMPLE_TOKENS).toBe(1000);
    const lowSampleSnap = await collectUiSnapshot({
      daemonPort: 8788,
      window: '24h',
      now: () => now,
      fetcher: makeFetcher([
        {
          hour,
          dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'runcrate' },
          count: 615, durationCount: 615, durationSumMs: 615000, durationMaxMs: 2000,
          durationHistogram: Array.from({ length: 18 }, () => 0),
          inputTokens: 36_000_000, cachedInputTokens: 0, uncachedInputTokens: 148,
          outputTokens: 360_000, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 611, unknownOutput: 0, unknownReasoning: 615
        },
        {
          hour,
          dimensions: { type: 'attempt.finish', kind: 'user', outcome: 'passed', source: 'tokenharbor' },
          count: 1, durationCount: 1, durationSumMs: 500, durationMaxMs: 500,
          durationHistogram: Array.from({ length: 18 }, () => 0),
          inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0,
          outputTokens: 0, reasoningTokens: 0, unknownInput: 0, unknownCachedInput: 0, unknownOutput: 0, unknownReasoning: 1
        }
      ])
    });
    const lowHtml = renderStaticSnapshotHtml(lowSampleSnap);
    expect(lowHtml).toContain('Low sample');
    expect(lowHtml).toContain('0 / 148 tok measured');
    expect(lowHtml).toContain('0 / 148 tok measured (4/615 att)');
    expect(lowHtml).toContain('0 / 0 tok measured (1/1 att)');
    expect(lowHtml).not.toContain('0% hit');
    expect(lowHtml).not.toContain('0.0% cache hit');
    expect(lowHtml).not.toContain('NaN');

    // Verify client dashboard script has valid JavaScript syntax.
    expect(() => new Function(UI_CLIENT_JS)).not.toThrow();
  });
});
