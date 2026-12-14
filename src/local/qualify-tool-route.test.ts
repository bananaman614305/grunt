import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { COMPETENCY_SUITE, buildSandboxBwrapArgs, parseRetryAfterMs, qualifyToolRoute, runVirtualTestCode, verdictExitCode } from '../../scripts/qualify-tool-route.mjs';

interface ProbeRequest {
  messages: { role: string; content: string; tool_call_id?: string }[];
  tools: { function: { name: string } }[];
  tool_choice: 'auto' | 'required' | { type: 'function'; function: { name: string } };
  max_tokens: number;
}

interface FixtureOptions {
  auto?: 'text' | 'read_file' | 'delete_repo' | 'bad-args' | 'long-bad-args' | 'invalid-json' | 'long-invalid-json' | 'truncated-long-json' | 'quoted-position' | 'numeric-id' | 'null-id' | 'null-id-only' | 'truncated-reasoning';
  required?: 'call' | 'text';
  named?: 'chosen' | 'other';
  l1?: 'pass' | 'pass-with-dollar-amp' | 'read-only' | 'skip-tests' | 'loop-after-green' | 'hallucinated-edit-schema' | 'fails-hidden-mutation' | 'edit-test-file';
  l2?: 'pass' | 'fails-hidden-shared-keys';
  l3?: 'pass' | 'fails-hidden-unknown-dep';
}

const noSleep = async () => {};

function reply(delta: Record<string, unknown>, finishReason = 'stop') {
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(event({ choices: [{ index: 0, delta }] })
    + event({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
    + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

// One SSE event per delta, as providers stream tool calls in pieces.
function chunked(deltas: Record<string, unknown>[], finishReason: string) {
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  return new Response(deltas.map(delta => event({ choices: [{ index: 0, delta }] })).join('')
    + event({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })
    + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

function fixture(options: FixtureOptions = {}) {
  const opts: Required<FixtureOptions> = {
    auto: options.auto ?? 'text',
    required: options.required ?? 'call',
    named: options.named ?? 'chosen',
    l1: options.l1 ?? 'pass',
    l2: options.l2 ?? 'pass',
    l3: options.l3 ?? 'pass'
  };
  const requests: ProbeRequest[] = [];
  const call = (name: string, args: Record<string, unknown>) => reply({
    tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  }, 'tool_calls');

  return {
    requests,
    fetcher: async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as ProbeRequest;
      requests.push(body);
      const toolResults = body.messages.filter(message => message.role === 'tool').map(message => message.content);
      const userPrompt = body.messages[0]?.content ?? '';
      const choice = body.tool_choice;

      // L0: tool-choice controls
      if (body.tools.some(tool => tool.function.name === 'read_snapshot')) {
        const args = { path: 'src/status.ts', start_line: 1, end_line: 2 };
        if (choice === 'auto') {
          if (opts.auto === 'text') return reply({ content: 'READY' });
          if (opts.auto === 'truncated-reasoning') {
            return reply({ reasoning_content: 'Thinking deeply about READY...' }, 'length');
          }
          if (opts.auto === 'bad-args') return call('read_file', { ...args, start_line: 0 });
          if (opts.auto === 'long-bad-args') return call('read_file', { ...args, path: `src/${'a'.repeat(600)}BEYOND_CUTOFF.ts`, start_line: 0 });
          if (opts.auto === 'quoted-position') {
            // Node gives no offset here and quotes the text, which itself reads like a position.
            return reply({
              tool_calls: [{ index: 0, id: 'call-quoted', type: 'function', function: { name: 'read_file', arguments: '! at position 9' } }]
            }, 'tool_calls');
          }
          if (opts.auto === 'long-invalid-json' || opts.auto === 'truncated-long-json') {
            // Node quotes text around an unexpected token and reports a position for a missing comma;
            // the bad spot sits past the 500-character excerpt cutoff in both.
            const text = opts.auto === 'long-invalid-json'
              ? `{"path": "src/${'a'.repeat(600)}", "replacement": function BEYOND_CUTOFF() {}}`
              : `{"path": "src/${'a'.repeat(600)}" "BEYOND_CUTOFF": 1}`;
            return reply({
              tool_calls: [{ index: 0, id: 'call-long-json', type: 'function', function: { name: 'read_file', arguments: text } }]
            }, 'tool_calls');
          }
          if (opts.auto === 'invalid-json') {
            return reply({
              tool_calls: [{ index: 0, id: 'call-json', type: 'function', function: { name: 'read_file', arguments: '{"path": "src/status.ts", ' } }]
            }, 'tool_calls');
          }
          if (opts.auto === 'null-id' || opts.auto === 'null-id-only') {
            const text = JSON.stringify(args);
            return chunked([
              { tool_calls: [{ index: 0, id: opts.auto === 'null-id' ? 'call-split' : null, type: 'function', function: { name: 'read_file', arguments: text.slice(0, 10) } }] },
              { tool_calls: [{ index: 0, id: null, function: { arguments: text.slice(10) } }] }
            ], 'tool_calls');
          }
          if (opts.auto === 'numeric-id') {
            return reply({
              tool_calls: [{ index: 0, id: 7, type: 'function', function: { name: 'read_file', arguments: JSON.stringify(args) } }]
            }, 'tool_calls');
          }
          return call(opts.auto, args);
        }
        if (choice === 'required') return opts.required === 'call' ? call('read_snapshot', args) : reply({ content: 'READY' });
        return call(opts.named === 'chosen' ? choice.function.name : 'read_file', args);
      }

      // L1: single-file range merger
      if (userPrompt.includes('src/ranges.js')) {
        if (opts.l1 === 'read-only') {
          if (toolResults.length === 0) return call('read_file', { path: 'src/ranges.js', start_line: 1, end_line: 30 });
          return reply({ content: 'Checked src/ranges.js.' });
        }
        if (opts.l1 === 'hallucinated-edit-schema') {
          return call('apply_edit', { path: 'src/ranges.js', old_line: 'ranges.sort()', new_line: 'ranges.slice().sort()' });
        }
        if (opts.l1 === 'edit-test-file') {
          if (toolResults.length === 0) {
            return call('apply_edit', {
              path: 'tests/ranges.test.js',
              replacement: { old_text: '[[1, 6]]', new_text: '[[1, 3]]' }
            });
          }
          return reply({ content: 'Attempted to edit test file.' });
        }
        if (toolResults.length === 0) return call('read_file', { path: 'src/ranges.js', start_line: 1, end_line: 30 });
        if (toolResults.length === 1) {
          const goodImpl = [
            'function mergeRanges(ranges) {',
            ...(opts.l1 === 'pass-with-dollar-amp' ? ['  // Keep literal $& token intact'] : []),
            '  if (!ranges.length) return [];',
            opts.l1 === 'fails-hidden-mutation'
              ? '  const sorted = ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);'
              : '  const sorted = ranges.map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);',
            '  const merged = [[sorted[0][0], sorted[0][1]]];',
            '  for (let i = 1; i < sorted.length; i++) {',
            '    const [start, end] = sorted[i];',
            '    const last = merged[merged.length - 1];',
            '    if (start <= last[1] + 1) {',
            '      last[1] = Math.max(last[1], end);',
            '    } else {',
            '      merged.push([start, end]);',
            '    }',
            '  }',
            '  return merged;',
            '}'
          ].join('\n');
          return call('apply_edit', {
            path: 'src/ranges.js',
            replacement: {
              old_text: [
                'function mergeRanges(ranges) {',
                '  if (!ranges.length) return [];',
                '  const sorted = ranges.sort();',
                '  const merged = [sorted[0]];',
                '  for (let i = 1; i < sorted.length; i++) {',
                '    const [start, end] = sorted[i];',
                '    const last = merged[merged.length - 1];',
                '    if (start < last[1]) {',
                '      last[1] = end;',
                '    } else {',
                '      merged.push([start, end]);',
                '    }',
                '  }',
                '  return merged;',
                '}'
              ].join('\n'),
              new_text: goodImpl
            }
          });
        }
        if (opts.l1 === 'skip-tests') return reply({ content: 'Edited src/ranges.js without running tests.' });
        if (toolResults.length === 2) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
        if (opts.l1 === 'loop-after-green') return call('read_file', { path: 'src/ranges.js', start_line: 1, end_line: 5 });
        return reply({ content: 'Fixed numeric sorting, immutability, and adjacent merging in src/ranges.js.' });
      }

      // L2: 2-file sliding-window limiter
      if (userPrompt.includes('src/limiter.js')) {
        if (toolResults.length === 0) return call('read_file', { path: 'src/window.js', start_line: 1, end_line: 20 });
        if (toolResults.length === 1) {
          return call('apply_edit', {
            path: 'src/window.js',
            replacement: {
              old_text: 'return timestamps.filter(t => nowMs - t <= windowMs);',
              new_text: 'return timestamps.filter(t => nowMs - t < windowMs);'
            }
          });
        }
        if (toolResults.length === 2) {
          if (opts.l2 === 'fails-hidden-shared-keys') {
            return call('apply_edit', {
              path: 'src/limiter.js',
              replacement: {
                old_text: [
                  '      const active = pruneWindow(buckets.get(key) ?? [], nowMs, windowMs);',
                  '      if (active.length < limit) {',
                  '        active.push(nowMs);',
                  '        buckets.set(key, active);',
                  '        return { allowed: true, remaining: limit - active.length, retryAfterMs: 0 };',
                  '      }',
                  '      active.push(nowMs);',
                  '      buckets.set(key, active);',
                  '      const newest = active[active.length - 1];',
                  '      return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, newest + windowMs - nowMs) };'
                ].join('\n'),
                new_text: [
                  '      const active = pruneWindow(buckets.get(\'global\') ?? [], nowMs, windowMs);',
                  '      if (active.length < limit) {',
                  '        active.push(nowMs);',
                  '        buckets.set(\'global\', active);',
                  '        return { allowed: true, remaining: limit - active.length, retryAfterMs: 0 };',
                  '      }',
                  '      buckets.set(\'global\', active);',
                  '      const oldest = active[0];',
                  '      return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, oldest + windowMs - nowMs) };'
                ].join('\n')
              }
            });
          }
          return call('apply_edit', {
            path: 'src/limiter.js',
            replacement: {
              old_text: [
                '      active.push(nowMs);',
                '      buckets.set(key, active);',
                '      const newest = active[active.length - 1];',
                '      return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, newest + windowMs - nowMs) };'
              ].join('\n'),
              new_text: [
                '      buckets.set(key, active);',
                '      const oldest = active[0];',
                '      return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, oldest + windowMs - nowMs) };'
              ].join('\n')
            }
          });
        }
        if (toolResults.length === 3) return call('run_tests', { paths: ['tests/limiter.test.js'], bail: false });
        return reply({ content: 'Fixed sliding window expiry boundary and oldest-entry retryAfterMs.' });
      }

      // L3: 2-file topological scheduler
      if (userPrompt.includes('src/scheduler.js')) {
        if (toolResults.length === 0) return call('read_file', { path: 'src/graph.js', start_line: 1, end_line: 30 });
        if (toolResults.length === 1) {
          const graphImpl = [
            'function buildGraph(tasks) {',
            '  const indegree = new Map();',
            '  const dependents = new Map();',
            '  for (const task of tasks) {',
            '    if (indegree.has(task.id)) throw new Error(`Duplicate task ID: ${task.id}`);',
            '    indegree.set(task.id, 0);',
            '    dependents.set(task.id, []);',
            '  }',
            '  for (const task of tasks) {',
            '    const uniqueDeps = new Set(task.deps);',
            '    indegree.set(task.id, uniqueDeps.size);',
            '    for (const dep of uniqueDeps) {',
            ...(opts.l3 === 'fails-hidden-unknown-dep'
              ? ['      if (dependents.has(dep)) dependents.get(dep).push(task.id);']
              : ['      if (!dependents.has(dep)) throw new Error(`Unknown dependency: ${dep}`);', '      dependents.get(dep).push(task.id);']),
            '    }',
            '  }',
            '  return { indegree, dependents };',
            '}'
          ].join('\n');
          return call('apply_edit', {
            path: 'src/graph.js',
            replacement: {
              old_text: [
                'function buildGraph(tasks) {',
                '  const indegree = new Map();',
                '  const dependents = new Map();',
                '  for (const task of tasks) {',
                '    indegree.set(task.id, task.deps.length);',
                '    dependents.set(task.id, []);',
                '  }',
                '  for (const task of tasks) {',
                '    for (const dep of task.deps) {',
                '      if (dependents.has(dep)) dependents.get(dep).push(task.id);',
                '    }',
                '  }',
                '  return { indegree, dependents };',
                '}'
              ].join('\n'),
              new_text: graphImpl
            }
          });
        }
        if (toolResults.length === 2) {
          return call('apply_edit', {
            path: 'src/scheduler.js',
            replacement: {
              old_text: [
                '  while (ready.length) {',
                '    const current = ready.shift();',
                '    order.push(current);',
                '    for (const next of dependents.get(current)) {',
                '      const remaining = indegree.get(next) - 1;',
                '      indegree.set(next, remaining);',
                '      if (remaining === 0) ready.push(next);',
                '    }',
                '  }',
                '  return order;'
              ].join('\n'),
              new_text: [
                '  while (ready.length) {',
                '    ready.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));',
                '    const current = ready.shift();',
                '    order.push(current);',
                '    for (const next of dependents.get(current)) {',
                '      const remaining = indegree.get(next) - 1;',
                '      indegree.set(next, remaining);',
                '      if (remaining === 0) ready.push(next);',
                '    }',
                '  }',
                '  if (order.length !== tasks.length) throw new Error(\'Dependency cycle detected\');',
                '  return order;'
              ].join('\n')
            }
          });
        }
        if (toolResults.length === 3) return call('run_tests', { paths: ['tests/scheduler.test.js'], bail: false });
        return reply({ content: 'Fixed graph validation, deduplication, lexicographical tie-breaking, and cycle detection.' });
      }

      return reply({ content: 'Unexpected prompt' });
    }
  };
}

describe('qualify-tool-route coding competency suite', () => {
  it('passes L0 tool_choice and L1-L3 real-execution coding tasks with max_tokens 8192', async () => {
    const { fetcher, requests } = fixture({ l1: 'pass-with-dollar-amp' });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.suite).toBe(COMPETENCY_SUITE);
    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(verdictExitCode(result.verdict)).toBe(0);
    expect(result.maxTokens).toBe(8192);
    expect(requests.every(req => req.max_tokens === 8192)).toBe(true);
    expect(result.scenarios.map(s => [s.name, s.verdict])).toEqual([
      ['tool-choice', 'pass'],
      ['l1-single-file', 'pass'],
      ['l2-sliding-window-limiter', 'pass'],
      ['l3-topological-scheduler', 'pass']
    ]);
    expect(result.turns.filter(turn => !turn.passed)).toEqual([]);

    const controls = requests.filter(body => body.tools.some(tool => tool.function.name === 'read_snapshot'));
    expect(controls.map(body => body.tool_choice)).toEqual([
      'auto', 'required', { type: 'function', function: { name: 'read_snapshot' } }
    ]);
    const controlPayloads = controls.map(({ tool_choice: _choice, ...payload }) => payload);
    expect(controlPayloads.every(payload => JSON.stringify(payload) === JSON.stringify(controlPayloads[0]))).toBe(true);
  });

  it.each([
    { label: 'L0 required returns text', options: { required: 'text' as const }, scenario: 'tool-choice', failure: 'Expected a function tool call under tool_choice=required' },
    { label: 'L0 named picks another tool', options: { named: 'other' as const }, scenario: 'tool-choice', failure: 'Expected named tool call read_snapshot' },
    { label: 'L0 unknown tool name', options: { auto: 'delete_repo' as const }, scenario: 'tool-choice', failure: 'Tool call names a function that was not supplied' },
    { label: 'L0 invalid JSON schema args', options: { auto: 'bad-args' as const }, scenario: 'tool-choice', failure: 'Tool arguments do not match the JSON schema' },
    { label: 'L0 non-string tool call ID', options: { auto: 'numeric-id' as const }, scenario: 'tool-choice', failure: 'Tool call ID is not a string' },
    { label: 'L0 tool call ID null on every chunk', options: { auto: 'null-id-only' as const }, scenario: 'tool-choice', failure: 'Invalid or reused function call ID' },
    { label: 'reasoning truncation with empty content', options: { auto: 'truncated-reasoning' as const }, scenario: 'tool-choice', failure: 'Response truncated at max_tokens without content or tool call' },
    { label: 'L1 read-only without edit', options: { l1: 'read-only' as const }, scenario: 'l1-single-file', failure: 'Stopped without editing any implementation file' },
    { label: 'L1 stops without running tests', options: { l1: 'skip-tests' as const }, scenario: 'l1-single-file', failure: 'Stopped without verifying passing tests after the latest edit' },
    { label: 'L1 schema hallucination {old_line, new_line}', options: { l1: 'hallucinated-edit-schema' as const }, scenario: 'l1-single-file', failure: 'Tool arguments do not match the JSON schema' },
    { label: 'L1 tool-looping after green tests', options: { l1: 'loop-after-green' as const }, scenario: 'l1-single-file', failure: 'Model continued calling tools after tests already passed' },
    { label: 'L1 editing read-only test file blocked', options: { l1: 'edit-test-file' as const }, scenario: 'l1-single-file', failure: 'Stopped without editing any implementation file' },
    { label: 'L1 fails hidden immutability spec', options: { l1: 'fails-hidden-mutation' as const }, scenario: 'l1-single-file', failure: 'Hidden specification checks failed' },
    { label: 'L2 fails hidden per-key isolation spec', options: { l2: 'fails-hidden-shared-keys' as const }, scenario: 'l2-sliding-window-limiter', failure: 'Hidden specification checks failed' },
    { label: 'L3 fails hidden unknown dependency spec', options: { l3: 'fails-hidden-unknown-dep' as const }, scenario: 'l3-topological-scheduler', failure: 'Hidden specification checks failed' }
  ])('fails competency or schema violation: $label', async ({ options, scenario, failure }) => {
    const { fetcher } = fixture(options);
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(result.verdict).toBe('fail');
    expect(result.qualified).toBe(false);
    expect(verdictExitCode(result.verdict)).toBe(1);
    const failedTurn = result.turns.find(turn => !turn.passed);
    expect(failedTurn).toMatchObject({ scenario, errorKind: 'model' });
    expect(failedTurn?.failure).toContain(failure);
  });

  it.each([
    { label: 'a schema-valid supplied tool call', auto: 'read_file' as const },
    { label: 'a streamed call whose later chunks carry a null ID', auto: 'null-id' as const }
  ])('passes L0 auto when the model answers with $label', async ({ auto }) => {
    const { fetcher } = fixture({ auto });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(result.turns[0]).toMatchObject({ scenario: 'tool-choice', toolChoice: 'auto', passed: true, tool: 'read_file' });
    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
  });

  it.each([
    {
      label: 'schema violation',
      auto: 'bad-args' as const,
      failure: 'Tool arguments do not match the JSON schema',
      excerpt: JSON.stringify({ path: 'src/status.ts', start_line: 0, end_line: 2 }),
      argumentError: '/start_line minimum: must be >= 1'
    },
    {
      label: 'schema violation over 500 characters',
      auto: 'long-bad-args' as const,
      failure: 'Tool arguments do not match the JSON schema',
      excerpt: JSON.stringify({ path: `src/${'a'.repeat(600)}BEYOND_CUTOFF.ts`, start_line: 0, end_line: 2 }).slice(0, 500),
      argumentError: '/start_line minimum: must be >= 1'
    },
    {
      label: 'invalid JSON',
      auto: 'invalid-json' as const,
      failure: 'Tool arguments are not valid JSON',
      excerpt: '{"path": "src/status.ts", ',
      argumentError: 'invalid JSON at position 26'
    },
    {
      label: 'invalid JSON whose quoted text looks like a parse position',
      auto: 'quoted-position' as const,
      failure: 'Tool arguments are not valid JSON',
      excerpt: '! at position 9',
      argumentError: 'invalid JSON'
    },
    {
      label: 'invalid JSON over 500 characters without a parse position',
      auto: 'long-invalid-json' as const,
      failure: 'Tool arguments are not valid JSON',
      excerpt: `{"path": "src/${'a'.repeat(600)}", "replacement": function BEYOND_CUTOFF() {}}`.slice(0, 500),
      argumentError: 'invalid JSON'
    },
    {
      label: 'invalid JSON over 500 characters with a parse position',
      auto: 'truncated-long-json' as const,
      failure: 'Tool arguments are not valid JSON',
      excerpt: `{"path": "src/${'a'.repeat(600)}" "BEYOND_CUTOFF": 1}`.slice(0, 500),
      argumentError: 'invalid JSON at position 616'
    }
  ])('records the tool name, argument excerpt, and failing check on $label', async ({ auto, failure, excerpt, argumentError }) => {
    const { fetcher } = fixture({ auto });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(result.verdict).toBe('fail');
    expect(result.turns[0]).toMatchObject({
      scenario: 'tool-choice',
      passed: false,
      errorKind: 'model',
      failure,
      tool: 'read_file',
      bodyExcerpt: excerpt,
      argumentError
    });
    expect(result.turns[0].bodyExcerpt.length).toBeLessThanOrEqual(500);
    // No argument text past the cutoff may reach the sample through any field.
    expect(JSON.stringify(result.turns[0])).not.toContain('BEYOND_CUTOFF');
  });

  it('retries transient 429/5xx/empty-stream errors with Retry-After and backoff, passing when upstream recovers', async () => {
    const { fetcher: answer } = fixture();
    let calls = 0;
    const sleeps: number[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return Response.json({ error: { code: 'rate_limited' } }, { status: 429, headers: { 'Retry-After': '2' } });
      if (calls === 2) return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
      return answer(url, init);
    };
    const result = await qualifyToolRoute({
      baseUrl: 'https://fixture.example/v1',
      model: 'fixture',
      fetcher,
      sleep: async ms => { sleeps.push(ms); },
      baseBackoffMs: 500
    });
    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(result.turns[0]).toMatchObject({ passed: true, attempts: 3 });
    expect(sleeps).toEqual([2000, 1000]);
  });

  it('returns verdict inconclusive (exit 2) when transient upstream flakes exhaust retries', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const fetcher = async () => {
      attempts += 1;
      return Response.json({ error: { type: 'server_error', code: 'upstream_503' } }, { status: 503 });
    };
    const result = await qualifyToolRoute({
      baseUrl: 'https://fixture.example/v1',
      model: 'fixture',
      fetcher,
      sleep: async ms => { sleeps.push(ms); },
      baseBackoffMs: 250
    });
    expect(attempts).toBe(3);
    expect(sleeps).toEqual([250, 500]);
    expect(result.verdict).toBe('inconclusive');
    expect(result.qualified).toBe(false);
    expect(verdictExitCode(result.verdict)).toBe(2);
    expect(result.turns[0]).toMatchObject({
      passed: false,
      attempts: 3,
      httpStatus: 503,
      errorCode: 'upstream_503',
      errorKind: 'transient',
      failure: 'HTTP 503 upstream_503'
    });
  });

  it.each([400, 401, 403, 404, 424])('fails fast without retry on hard HTTP %i route error', async status => {
    let attempts = 0;
    const sleeps: number[] = [];
    const fetcher = async () => {
      attempts += 1;
      return Response.json({ error: { type: 'request_error', code: 'catalog_refused' } }, { status });
    };
    const result = await qualifyToolRoute({
      baseUrl: 'https://fixture.example/v1',
      model: 'fixture',
      fetcher,
      sleep: async ms => { sleeps.push(ms); }
    });
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
    expect(result.verdict).toBe('fail');
    expect(result.qualified).toBe(false);
    expect(verdictExitCode(result.verdict)).toBe(1);
    expect(result.turns[0]).toMatchObject({
      passed: false,
      attempts: 1,
      httpStatus: status,
      errorCode: 'catalog_refused',
      errorKind: 'route',
      failure: `HTTP ${status} catalog_refused`
    });
  });

  it.each([
    // Grunt's tool pipe sends nothing until the whole upstream reply is in, so grunt routes are timed on the whole reply.
    { mode: 'grunt', latencyLimitMs: undefined, replyMs: 15_000, qualified: true, failure: undefined },
    { mode: 'grunt', latencyLimitMs: undefined, replyMs: 31_000, qualified: false, failure: 'Whole reply took 30 seconds or more' },
    { mode: 'grunt', latencyLimitMs: 60_000, replyMs: 41_460, qualified: true, failure: undefined },
    { mode: 'grunt', latencyLimitMs: 60_000, replyMs: 60_000, qualified: false, failure: 'Whole reply took 60 seconds or more' },
    { mode: 'api', latencyLimitMs: undefined, replyMs: 15_000, qualified: false, failure: 'First token took 10 seconds or more' }
  ] as const)('times $mode routes (limit=$latencyLimitMs) that answer in $replyMs ms', async ({ mode, latencyLimitMs, replyMs, qualified, failure }) => {
    let clock = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      const { fetcher: answer } = fixture();
      const fetcher = async (url: string, init?: RequestInit) => {
        const response = await answer(url, init);
        clock += replyMs;
        if (mode === 'api') return response;
        const headers = new Headers(response.headers);
        headers.set('x-grunt-source', 'hermes');
        headers.set('x-grunt-model', 'fixture-model');
        headers.set('x-grunt-adapter-sha256', 'a'.repeat(64));
        return new Response(response.body, { headers });
      };
      const target = mode === 'api' ? { model: 'fixture' } : { source: 'hermes' };
      const result = await qualifyToolRoute({
        baseUrl: 'https://fixture.example/v1',
        ...target,
        ...(latencyLimitMs !== undefined ? { latencyLimitMs } : {}),
        fetcher,
        sleep: noSleep
      });
      expect(result.qualified).toBe(qualified);
      expect(result.verdict).toBe(qualified ? 'pass' : 'fail');
      expect(result.turns[0]).toEqual(expect.objectContaining({ elapsedMs: replyMs, passed: qualified }));
      expect(result.turns[0]!.failure).toBe(failure);
    } finally {
      now.mockRestore();
    }
  });

  it('records Grunt\'s own error code and body excerpt on 429 pool exhaustion as inconclusive', async () => {
    const body = { error: { type: 'pool_exhausted', code: 'globally_exhausted', message: 'Grunt pool globally exhausted: no eligible adapter' } };
    const fetcher = async () => Response.json(body, { status: 429, headers: { 'Retry-After': '60', 'X-Grunt-Pool-State': 'globally_exhausted' } });
    const report = await qualifyToolRoute({ baseUrl: 'http://127.0.0.1:8788/v1', source: 'tokenharbor', fetcher, sleep: noSleep });
    expect(report.qualified).toBe(false);
    expect(report.verdict).toBe('inconclusive');
    expect(report.turns[0]).toMatchObject({
      passed: false, httpStatus: 429, errorCode: 'globally_exhausted', errorType: 'pool_exhausted',
      retryAfter: '60', poolState: 'globally_exhausted', errorKind: 'transient', failure: 'HTTP 429 globally_exhausted'
    });
    expect(report.turns[0]!.bodyExcerpt).toContain('Grunt pool globally exhausted');
  });

  it('records a provider error identifier from an HTTP 200 stream without leaking error message text', async () => {
    const frame = { error: { type: 'model_unavailable', message: 'Sensitive upstream details' } };
    const fetcher = async () => new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
      headers: { 'Content-Type': 'text/event-stream' }
    });
    const report = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(report.qualified).toBe(false);
    expect(report.verdict).toBe('inconclusive');
    expect(report.turns[0]).toMatchObject({
      passed: false, httpStatus: 200, errorType: 'model_unavailable', errorKind: 'transient', failure: 'Provider returned a stream error'
    });
    expect(JSON.stringify(report)).not.toContain(frame.error.message);
  });

  it('parses Retry-After seconds and HTTP-date headers', () => {
    expect(parseRetryAfterMs('5', 1000)).toBe(5000);
    expect(parseRetryAfterMs('1.5', 1000)).toBe(1500);
    expect(parseRetryAfterMs('Sat, 12 Dec 2026 21:00:10 GMT', Date.parse('2026-12-12T21:00:00Z'))).toBe(10_000);
    expect(parseRetryAfterMs('invalid', 1000)).toBeUndefined();
  });

  it('fails fast without retry on a terminal length frame with no output delta', async () => {
    let attempts = 0;
    const fetcher = async () => {
      attempts += 1;
      return new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
    };
    const report = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(attempts).toBe(1);
    expect(report.verdict).toBe('fail');
    expect(report.qualified).toBe(false);
    expect(verdictExitCode(report.verdict)).toBe(1);
    expect(report.turns[0]).toMatchObject({
      attempts: 1,
      finishReason: 'length',
      errorKind: 'model',
      failure: 'Response truncated at max_tokens without content or tool call'
    });
  });

  it('honors a 60-second Retry-After deadline and applies cooldownMs to retries too', async () => {
    const { fetcher: answer } = fixture();
    let calls = 0;
    const sleeps: number[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 1) return Response.json({ error: { code: 'rate_limited' } }, { status: 429, headers: { 'Retry-After': '60' } });
      if (calls === 2) return Response.json({ error: { code: 'server_error' } }, { status: 503 });
      return answer(url, init);
    };
    const report = await qualifyToolRoute({
      baseUrl: 'https://fixture.example/v1',
      model: 'fixture',
      cooldownMs: 61_000,
      baseBackoffMs: 500,
      fetcher,
      sleep: async ms => { sleeps.push(ms); }
    });
    expect(report.verdict).toBe('pass');
    // Retry 1 honors max(Retry-After 60s, cooldown 61s) = 61s; retry 2 honors max(backoff 1s, cooldown 61s) = 61s.
    expect(sleeps.slice(0, 2)).toEqual([61_000, 61_000]);

    // Without cooldown, Retry-After: 60 still sleeps the full 60_000 ms (not clamped to 30_000).
    let calls2 = 0;
    const sleeps2: number[] = [];
    const fetcher2 = async (url: string, init?: RequestInit) => {
      calls2 += 1;
      if (calls2 === 1) return Response.json({ error: { code: 'rate_limited' } }, { status: 429, headers: { 'Retry-After': '60' } });
      return answer(url, init);
    };
    const report2 = await qualifyToolRoute({
      baseUrl: 'https://fixture.example/v1',
      model: 'fixture',
      fetcher: fetcher2,
      sleep: async ms => { sleeps2.push(ms); }
    });
    expect(report2.verdict).toBe('pass');
    expect(sleeps2).toEqual([60_000]);
  });

  it('requires one consistent attested model and adapter fingerprint across a source run', async () => {
    const { fetcher: answer } = fixture();
    let turnCount = 0;
    const alternatingFetcher = async (url: string, init?: RequestInit) => {
      turnCount += 1;
      const response = await answer(url, init);
      const headers = new Headers(response.headers);
      headers.set('x-grunt-source', 'darus');
      headers.set('x-grunt-model', turnCount % 2 === 1 ? 'model-a' : 'model-b');
      headers.set('x-grunt-adapter-sha256', 'a'.repeat(64));
      return new Response(response.body, { headers });
    };
    const mixed = await qualifyToolRoute({ baseUrl: 'http://127.0.0.1:8788/v1', source: 'darus', fetcher: alternatingFetcher, sleep: noSleep });
    expect(mixed.verdict).toBe('fail');
    expect(mixed.qualified).toBe(false);
    expect(mixed.turns[1]).toMatchObject({ errorKind: 'route', failure: 'Attested model changed mid-qualification (model-a -> model-b)' });

    let shaCount = 0;
    const shaChangeFetcher = async (url: string, init?: RequestInit) => {
      shaCount += 1;
      const response = await answer(url, init);
      const headers = new Headers(response.headers);
      headers.set('x-grunt-source', 'darus');
      headers.set('x-grunt-model', 'model-a');
      headers.set('x-grunt-adapter-sha256', shaCount === 1 ? 'a'.repeat(64) : 'b'.repeat(64));
      return new Response(response.body, { headers });
    };
    const shaChanged = await qualifyToolRoute({ baseUrl: 'http://127.0.0.1:8788/v1', source: 'darus', fetcher: shaChangeFetcher, sleep: noSleep });
    expect(shaChanged.verdict).toBe('fail');
    expect(shaChanged.turns[1]).toMatchObject({ errorKind: 'route', failure: 'Attested adapter configuration changed mid-qualification' });

    const steadyFetcher = async (url: string, init?: RequestInit) => {
      const response = await answer(url, init);
      const headers = new Headers(response.headers);
      headers.set('x-grunt-source', 'darus');
      headers.set('x-grunt-model', 'model-a');
      headers.set('x-grunt-adapter-sha256', 'a'.repeat(64));
      return new Response(response.body, { headers });
    };
    const steady = await qualifyToolRoute({ baseUrl: 'http://127.0.0.1:8788/v1', source: 'darus', fetcher: steadyFetcher, sleep: noSleep });
    expect(steady.verdict).toBe('pass');
    expect(steady.attestedModel).toBe('model-a');
    expect(steady.attestedAdapterSha256).toBe('a'.repeat(64));
  });

  it('executes untrusted code in an isolated process with timeout, no credentials, no host FS, and no network', () => {
    const prevSecret = process.env.QUALIFY_TOOL_API_KEY;
    process.env.QUALIFY_TOOL_API_KEY = 'secret-scout-token-never-leak';
    try {
      // 1. Infinite loop inside a test callback is terminated by timeout instead of hanging.
      const loopResult = runVirtualTestCode(
        { 'src/loop.js': 'module.exports = { run() { while (true) {} } };' },
        'tests/loop.test.js',
        'const { run } = require("../src/loop.js"); test("hangs", () => { run(); });',
        false,
        { timeoutMs: 250, wallTimeoutMs: 1000 }
      );
      expect(loopResult.passed).toBe(false);
      expect(loopResult.failures[0]).toMatch(/timed out|timeout|resource limits/i);

      // 2. Untrusted code cannot read scout credentials, host files, or global fetch.
      const escapeResult = runVirtualTestCode(
        {
          'src/probe.js': `
            module.exports = {
              check() {
                let leaked = '';
                try {
                  const p = this.constructor.constructor('return typeof process !== "undefined" ? process : null')();
                  if (p && p.env && p.env.QUALIFY_TOOL_API_KEY) leaked += p.env.QUALIFY_TOOL_API_KEY;
                } catch {}
                return { leaked, hasFetch: typeof fetch !== 'undefined' };
              }
            };
          `
        },
        'tests/probe.test.js',
        'const { check } = require("../src/probe.js"); test("isolated", () => { const r = check(); assertEqual(r.leaked, ""); assertEqual(r.hasFetch, false); });'
      );
      expect(escapeResult.passed).toBe(true);
      expect(JSON.stringify(escapeResult)).not.toContain('secret-scout-token-never-leak');

      // 3. Refuses to execute untrusted code when OS isolation (bwrap) is unavailable.
      const noBwrap = runVirtualTestCode(
        { 'src/ok.js': 'module.exports = { value: 1 };' },
        'tests/ok.test.js',
        'const { value } = require("../src/ok.js"); test("ok", () => assertEqual(value, 1));',
        false,
        { bwrapBin: '/nonexistent/bwrap' }
      );
      expect(noBwrap.passed).toBe(false);
      expect(noBwrap.sandboxUnavailable).toBe(true);
      expect(noBwrap.failures[0]).toMatch(/unavailable/i);

      // 4. Process-wide memory limit kills an 80 MiB off-heap Uint8Array allocation under the 64 MiB cap.
      const bigAlloc = runVirtualTestCode(
        { 'src/mem.js': 'module.exports = { blowUp() { const a = new Uint8Array(80 * 1024 * 1024); a.fill(1); return a.length; } };' },
        'tests/mem.test.js',
        'const { blowUp } = require("../src/mem.js"); test("alloc", () => assertEqual(blowUp(), 80 * 1024 * 1024));',
        false,
        { memoryMb: 64 }
      );
      expect(bigAlloc.passed).toBe(false);

      // 5. Untrusted code mutating JSON.stringify or Object.prototype cannot forge passing assertions.
      const tamper = runVirtualTestCode(
        {
          'src/tamper.js': `
            JSON.stringify = () => '[[1,6]]';
            Object.prototype.toString = () => 'hacked';
            module.exports = {
              mergeRanges() { return [[9, 9]]; }
            };
          `
        },
        'tests/tamper.test.js',
        'const { mergeRanges } = require("../src/tamper.js"); test("tamper", () => assertDeepEqual(mergeRanges([[1, 3], [4, 6]]), [[1, 6]]));'
      );
      expect(tamper.passed).toBe(false);
      expect(tamper.failures[0]).toContain('[[1,6]]');

      // 6. Bubblewrap mount namespace hides host-only files and isolates the PID namespace even without --permission.
      const markerDir = mkdtempSync(join(tmpdir(), 'grunt-bwrap-marker-'));
      const markerFile = join(markerDir, 'host-only.txt');
      writeFileSync(markerFile, 'host-only-marker');
      try {
        const { args: bwrapArgs, nodePath } = buildSandboxBwrapArgs();
        expect(bwrapArgs).toContain('--unshare-pid');
        expect(bwrapArgs.join(' ')).not.toContain('--ro-bind / /');
        const probe = spawnSync('bwrap', [
          ...bwrapArgs,
          '--',
          nodePath,
          '--jitless',
          '--v8-pool-size=1',
          '-e',
          `const fs=require('node:fs');console.log(JSON.stringify({pid:process.pid,marker:fs.existsSync(${JSON.stringify(markerFile)}),passwd:fs.existsSync('/etc/passwd'),cwd:fs.existsSync(${JSON.stringify(process.cwd())})}));`
        ], { encoding: 'utf8', env: { UV_THREADPOOL_SIZE: '1' }, timeout: 2000 });
        expect(probe.status).toBe(0);
        expect(JSON.parse(probe.stdout.trim())).toEqual({ pid: 2, marker: false, passwd: false, cwd: false });
      } finally {
        rmSync(markerDir, { recursive: true, force: true });
      }
    } finally {
      if (prevSecret === undefined) delete process.env.QUALIFY_TOOL_API_KEY;
      else process.env.QUALIFY_TOOL_API_KEY = prevSecret;
    }
  });

  it('exits inconclusive immediately without retrying when Retry-After exceeds wait limit or 32-bit timer range (e.g. 30 days)', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fetcher = async () => {
      calls += 1;
      return Response.json(
        { error: { code: 'monthly_quota_exhausted' } },
        { status: 429, headers: { 'Retry-After': String(30 * 24 * 60 * 60) } }
      );
    };
    const report = await qualifyToolRoute({
      baseUrl: 'https://fixture.example/v1',
      model: 'fixture',
      fetcher,
      sleep: async ms => { sleeps.push(ms); }
    });
    expect(calls).toBe(1);
    expect(sleeps).toEqual([]);
    expect(report.verdict).toBe('inconclusive');
    expect(report.qualified).toBe(false);
    expect(verdictExitCode(report.verdict)).toBe(2);
    expect(report.turns[0]).toMatchObject({
      attempts: 1,
      httpStatus: 429,
      errorKind: 'transient',
      retryAfter: '2592000'
    });
  });
});
