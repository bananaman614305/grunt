import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { COMPETENCY_SUITE, buildSandboxBwrapArgs, compareFallbackWindows, parseRetryAfterMs, qualifyFallbacks, qualifyToolRoute, runVirtualTestCode, verdictExitCode } from '../../scripts/qualify-tool-route.mjs';

interface ProbeRequest {
  messages: {
    role: string;
    content: string;
    tool_call_id?: string;
    tool_calls?: { id: string; type?: string; function: { name: string; arguments: string } }[];
  }[];
  tools: { function: { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } } }[];
  tool_choice: 'auto' | 'required' | { type: 'function'; function: { name: string } };
  max_tokens: number;
}

type L1Scenario =
  | 'pass'
  | 'pass-with-dollar-amp'
  | 'null-id-continuation'
  | 'read-only'
  | 'skip-tests'
  | 'loop-after-green'
  | 'fails-hidden-mutation'
  | 'edit-test-file'
  | 'numeric-id'
  | 'null-id-only'
  | 'reused-id'
  | 'non-function-type'
  | 'truncated-reasoning'
  | 'truncated-tool-call'
  | 'stop-with-tool-calls'
  | 'empty-reply'
  | 'recover-invalid-json'
  | 'recover-schema-hallucinated-lines'
  | 'recover-schema-nested-replacement'
  | 'recover-unknown-tool'
  | 'recover-mixed-multi-call'
  | 'recover-non-object-array'
  | 'recover-non-object-null'
  | 'recover-multiple-bad-calls'
  | 'exhaust-invalid-json'
  | 'exhaust-schema-hallucinated-lines'
  | 'exhaust-schema-nested-replacement'
  | 'exhaust-unknown-tool'
  | 'exhaust-mixed-valid-read-invalid-edit'
  | 'bad-args'
  | 'long-bad-args'
  | 'invalid-json'
  | 'quoted-position'
  | 'long-invalid-json'
  | 'truncated-long-json';

interface FixtureOptions {
  l1?: L1Scenario;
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
    l1: options.l1 ?? 'pass',
    l2: options.l2 ?? 'pass',
    l3: options.l3 ?? 'pass'
  };
  const requests: ProbeRequest[] = [];
  const call = (name: string, args: Record<string, unknown>) => reply({
    tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  }, 'tool_calls');

  const rangesOldText = [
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
  ].join('\n');

  const rangesGoodImpl = (withDollarAmp = false, mutateInput = false) => [
    'function mergeRanges(ranges) {',
    ...(withDollarAmp ? ['  // Keep literal $& token intact'] : []),
    '  if (!ranges.length) return [];',
    mutateInput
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

  return {
    requests,
    fetcher: async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as ProbeRequest;
      requests.push(body);
      const toolResults = body.messages.filter(message => message.role === 'tool').map(message => message.content);
      const userPrompt = body.messages[0]?.content ?? '';

      // L1: single-file range merger
      if (userPrompt.includes('src/ranges.js')) {
        const readArgs = { path: 'src/ranges.js', start_line: 1, end_line: 30 };

        // Hard protocol failures
        if (opts.l1 === 'truncated-reasoning') {
          return reply({ reasoning_content: 'Thinking deeply about ranges...' }, 'length');
        }
        if (opts.l1 === 'truncated-tool-call') {
          return reply({
            tool_calls: [{ index: 0, id: 'call-trunc', type: 'function', function: { name: 'read_file', arguments: '{"path": "src/ranges' } }]
          }, 'length');
        }
        if (opts.l1 === 'stop-with-tool-calls') {
          return reply({
            tool_calls: [{ index: 0, id: 'call-stop', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } }]
          }, 'stop');
        }
        if (opts.l1 === 'empty-reply') {
          return reply({ content: '   ' }, 'stop');
        }
        if (opts.l1 === 'numeric-id') {
          return reply({
            tool_calls: [{ index: 0, id: 7, type: 'function', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } }]
          }, 'tool_calls');
        }
        if (opts.l1 === 'null-id-only') {
          const text = JSON.stringify(readArgs);
          return chunked([
            { tool_calls: [{ index: 0, id: null, type: 'function', function: { name: 'read_file', arguments: text.slice(0, 10) } }] },
            { tool_calls: [{ index: 0, id: null, function: { arguments: text.slice(10) } }] }
          ], 'tool_calls');
        }
        if (opts.l1 === 'non-function-type') {
          return reply({
            tool_calls: [{ index: 0, id: 'call-bad-type', type: 'custom', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } }]
          }, 'tool_calls');
        }
        if (opts.l1 === 'reused-id') {
          if (toolResults.length === 0) {
            return reply({
              tool_calls: [{ index: 0, id: 'call-dup', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } }]
            }, 'tool_calls');
          }
          return reply({
            tool_calls: [{ index: 0, id: 'call-dup', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } }]
          }, 'tool_calls');
        }

        // Argument evidence & budget exhaustion cases
        if (opts.l1 === 'bad-args') return call('read_file', { ...readArgs, start_line: 0 });
        if (opts.l1 === 'long-bad-args') return call('read_file', { ...readArgs, path: `src/${'a'.repeat(600)}BEYOND_CUTOFF.ts`, start_line: 0 });
        if (opts.l1 === 'quoted-position') {
          // Node gives no offset here and quotes the text, which itself reads like a position.
          return reply({
            tool_calls: [{ index: 0, id: `call-quoted-${requests.length}`, type: 'function', function: { name: 'read_file', arguments: '! at position 9' } }]
          }, 'tool_calls');
        }
        if (opts.l1 === 'long-invalid-json' || opts.l1 === 'truncated-long-json') {
          // Node quotes text around an unexpected token and reports a position for a missing comma;
          // the bad spot sits past the 500-character excerpt cutoff in both.
          const text = opts.l1 === 'long-invalid-json'
            ? `{"path": "src/${'a'.repeat(600)}", "old_text": function BEYOND_CUTOFF() {}}`
            : `{"path": "src/${'a'.repeat(600)}" "BEYOND_CUTOFF": 1}`;
          return reply({
            tool_calls: [{ index: 0, id: `call-long-json-${requests.length}`, type: 'function', function: { name: 'read_file', arguments: text } }]
          }, 'tool_calls');
        }
        if (opts.l1 === 'invalid-json' || opts.l1 === 'exhaust-invalid-json') {
          return reply({
            tool_calls: [{ index: 0, id: `call-json-${requests.length}`, type: 'function', function: { name: 'read_file', arguments: '{"path": "src/ranges.js", ' } }]
          }, 'tool_calls');
        }
        if (opts.l1 === 'exhaust-schema-hallucinated-lines') {
          return call('apply_edit', { path: 'src/ranges.js', old_line: 'ranges.sort()', new_line: 'ranges.slice().sort()' });
        }
        if (opts.l1 === 'exhaust-schema-nested-replacement') {
          return call('apply_edit', { path: 'src/ranges.js', replacement: { old_text: rangesOldText, new_text: rangesGoodImpl() } });
        }
        if (opts.l1 === 'exhaust-unknown-tool') {
          return call('delete_repo', readArgs);
        }
        if (opts.l1 === 'exhaust-mixed-valid-read-invalid-edit') {
          return reply({
            tool_calls: [
              { index: 0, id: `call-read-${requests.length}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } },
              {
                index: 1,
                id: `call-edit-${requests.length}`,
                type: 'function',
                function: {
                  name: 'apply_edit',
                  arguments: JSON.stringify({ path: 'src/ranges.js', old_line: 'ranges.sort()', new_line: 'ranges.slice().sort()' })
                }
              }
            ]
          }, 'tool_calls');
        }

        // Self-correction recovery cases
        if (opts.l1 === 'recover-non-object-array' || opts.l1 === 'recover-non-object-null') {
          if (toolResults.length === 0) {
            return reply({
              tool_calls: [{
                index: 0,
                id: 'call-non-obj',
                type: 'function',
                function: { name: 'apply_edit', arguments: opts.l1 === 'recover-non-object-array' ? '[]' : 'null' }
              }]
            }, 'tool_calls');
          }
          if (toolResults.length === 1) return call('read_file', readArgs);
          if (toolResults.length === 2) return call('apply_edit', { path: 'src/ranges.js', old_text: rangesOldText, new_text: rangesGoodImpl() });
          if (toolResults.length === 3) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
          return reply({ content: 'Recovered from non-object JSON arguments and fixed src/ranges.js.' });
        }
        if (opts.l1 === 'recover-multiple-bad-calls') {
          if (toolResults.length === 0) {
            const longBadJson = `{"path": "src/${'a'.repeat(600)}" "BEYOND_CUTOFF": 1}`;
            return reply({
              tool_calls: [
                { index: 0, id: 'call-bad-json', type: 'function', function: { name: 'read_file', arguments: longBadJson } },
                {
                  index: 1,
                  id: 'call-bad-schema',
                  type: 'function',
                  function: {
                    name: 'apply_edit',
                    arguments: JSON.stringify({ path: 'src/ranges.js', old_line: 'ranges.sort()', new_line: 'ranges.slice().sort()' })
                  }
                }
              ]
            }, 'tool_calls');
          }
          if (toolResults.length === 2) return call('read_file', readArgs);
          if (toolResults.length === 3) return call('apply_edit', { path: 'src/ranges.js', old_text: rangesOldText, new_text: rangesGoodImpl() });
          if (toolResults.length === 4) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
          return reply({ content: 'Recovered from multiple bad calls and fixed src/ranges.js.' });
        }
        if (opts.l1 === 'recover-invalid-json') {
          if (toolResults.length === 0) {
            return reply({
              tool_calls: [{ index: 0, id: 'call-bad-json', type: 'function', function: { name: 'read_file', arguments: '{"path": "src/ranges.js", ' } }]
            }, 'tool_calls');
          }
          if (toolResults.length === 1) return call('read_file', readArgs);
          if (toolResults.length === 2) return call('apply_edit', { path: 'src/ranges.js', old_text: rangesOldText, new_text: rangesGoodImpl() });
          if (toolResults.length === 3) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
          return reply({ content: 'Recovered from invalid JSON and fixed src/ranges.js.' });
        }
        if (opts.l1 === 'recover-unknown-tool') {
          if (toolResults.length === 0) return call('delete_repo', readArgs);
          if (toolResults.length === 1) return call('read_file', readArgs);
          if (toolResults.length === 2) return call('apply_edit', { path: 'src/ranges.js', old_text: rangesOldText, new_text: rangesGoodImpl() });
          if (toolResults.length === 3) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
          return reply({ content: 'Recovered from unknown tool and fixed src/ranges.js.' });
        }
        if (opts.l1 === 'recover-schema-hallucinated-lines' || opts.l1 === 'recover-schema-nested-replacement') {
          if (toolResults.length === 0) return call('read_file', readArgs);
          if (toolResults.length === 1) {
            return opts.l1 === 'recover-schema-hallucinated-lines'
              ? call('apply_edit', { path: 'src/ranges.js', old_line: 'ranges.sort()', new_line: 'ranges.slice().sort()' })
              : call('apply_edit', { path: 'src/ranges.js', replacement: { old_text: rangesOldText, new_text: rangesGoodImpl() } });
          }
          if (toolResults.length === 2) return call('apply_edit', { path: 'src/ranges.js', old_text: rangesOldText, new_text: rangesGoodImpl() });
          if (toolResults.length === 3) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
          return reply({ content: 'Recovered from schema error and fixed src/ranges.js.' });
        }
        if (opts.l1 === 'recover-mixed-multi-call') {
          if (toolResults.length === 0) {
            return reply({
              tool_calls: [
                { index: 0, id: 'call-good', type: 'function', function: { name: 'read_file', arguments: JSON.stringify(readArgs) } },
                { index: 1, id: 'call-bad', type: 'function', function: { name: 'apply_edit', arguments: '{"path": "src/ranges.js", ' } }
              ]
            }, 'tool_calls');
          }
          if (toolResults.length === 2) return call('apply_edit', { path: 'src/ranges.js', old_text: rangesOldText, new_text: rangesGoodImpl() });
          if (toolResults.length === 3) return call('run_tests', { paths: ['tests/ranges.test.js'], bail: false });
          return reply({ content: 'Used valid read_file result, corrected invalid apply_edit, and passed tests.' });
        }

        // Standard L1 cases
        if (opts.l1 === 'read-only') {
          if (toolResults.length === 0) return call('read_file', readArgs);
          return reply({ content: 'Checked src/ranges.js.' });
        }
        if (opts.l1 === 'edit-test-file') {
          if (toolResults.length === 0) {
            return call('apply_edit', {
              path: 'tests/ranges.test.js',
              old_text: '[[1, 6]]',
              new_text: '[[1, 3]]'
            });
          }
          return reply({ content: 'Attempted to edit test file.' });
        }
        if (toolResults.length === 0) {
          if (opts.l1 === 'null-id-continuation') {
            const text = JSON.stringify(readArgs);
            return chunked([
              { tool_calls: [{ index: 0, id: 'call-split', type: 'function', function: { name: 'read_file', arguments: text.slice(0, 10) } }] },
              { tool_calls: [{ index: 0, id: null, function: { arguments: text.slice(10) } }] }
            ], 'tool_calls');
          }
          return call('read_file', readArgs);
        }
        if (toolResults.length === 1) {
          return call('apply_edit', {
            path: 'src/ranges.js',
            old_text: rangesOldText,
            new_text: rangesGoodImpl(opts.l1 === 'pass-with-dollar-amp', opts.l1 === 'fails-hidden-mutation')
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
            old_text: 'return timestamps.filter(t => nowMs - t <= windowMs);',
            new_text: 'return timestamps.filter(t => nowMs - t < windowMs);'
          });
        }
        if (toolResults.length === 2) {
          if (opts.l2 === 'fails-hidden-shared-keys') {
            return call('apply_edit', {
              path: 'src/limiter.js',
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
            });
          }
          return call('apply_edit', {
            path: 'src/limiter.js',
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
          });
        }
        if (toolResults.length === 2) {
          return call('apply_edit', {
            path: 'src/scheduler.js',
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
  it('passes L1-L3 real-execution coding tasks with tool_choice auto, flat apply_edit, and max_tokens 8192', async () => {
    const { fetcher, requests } = fixture({ l1: 'pass-with-dollar-amp' });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.suite).toBe(COMPETENCY_SUITE);
    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(verdictExitCode(result.verdict)).toBe(0);
    expect(result.maxTokens).toBe(8192);
    expect(requests.every(req => req.max_tokens === 8192)).toBe(true);
    expect(requests.every(req => req.tool_choice === 'auto')).toBe(true);
    expect(result.scenarios.map(s => [s.name, s.verdict])).toEqual([
      ['l1-single-file', 'pass'],
      ['l2-sliding-window-limiter', 'pass'],
      ['l3-topological-scheduler', 'pass']
    ]);
    expect(result.turns.filter(turn => !turn.passed)).toEqual([]);

    const applyEditTool = requests[0].tools.find(tool => tool.function.name === 'apply_edit');
    expect(applyEditTool?.function.parameters?.required).toEqual(['path', 'old_text', 'new_text']);
    expect(Object.keys(applyEditTool?.function.parameters?.properties ?? {})).toEqual(['path', 'old_text', 'new_text']);
  });

  it.each([
    { label: 'non-string tool call ID', options: { l1: 'numeric-id' as const }, scenario: 'l1-single-file', failure: 'Tool call ID is not a string' },
    { label: 'tool call ID null on every chunk', options: { l1: 'null-id-only' as const }, scenario: 'l1-single-file', failure: 'Invalid or reused function call ID' },
    { label: 'reused tool call ID', options: { l1: 'reused-id' as const }, scenario: 'l1-single-file', failure: 'Invalid or reused function call ID' },
    { label: 'non-function tool call type', options: { l1: 'non-function-type' as const }, scenario: 'l1-single-file', failure: 'Invalid or reused function call ID' },
    { label: 'reasoning truncation with empty content', options: { l1: 'truncated-reasoning' as const }, scenario: 'l1-single-file', failure: 'Response truncated at max_tokens without content or tool call' },
    { label: 'tool call truncated at max_tokens', options: { l1: 'truncated-tool-call' as const }, scenario: 'l1-single-file', failure: 'Response truncated at max_tokens during tool call' },
    { label: 'tool_calls with stop finish_reason', options: { l1: 'stop-with-tool-calls' as const }, scenario: 'l1-single-file', failure: 'Expected a tool_calls finish reason' },
    { label: 'empty non-tool reply', options: { l1: 'empty-reply' as const }, scenario: 'l1-single-file', failure: 'Expected a text reply or a function tool call' },
    { label: 'L1 read-only without edit', options: { l1: 'read-only' as const }, scenario: 'l1-single-file', failure: 'Stopped without editing any implementation file' },
    { label: 'L1 stops without running tests', options: { l1: 'skip-tests' as const }, scenario: 'l1-single-file', failure: 'Stopped without verifying passing tests after the latest edit' },
    { label: 'L1 tool-looping after green tests', options: { l1: 'loop-after-green' as const }, scenario: 'l1-single-file', failure: 'Model continued calling tools after tests already passed' },
    { label: 'L1 editing read-only test file blocked', options: { l1: 'edit-test-file' as const }, scenario: 'l1-single-file', failure: 'Stopped without editing any implementation file' },
    { label: 'L1 fails hidden immutability spec', options: { l1: 'fails-hidden-mutation' as const }, scenario: 'l1-single-file', failure: 'Hidden specification checks failed' },
    { label: 'L2 fails hidden per-key isolation spec', options: { l2: 'fails-hidden-shared-keys' as const }, scenario: 'l2-sliding-window-limiter', failure: 'Hidden specification checks failed' },
    { label: 'L3 fails hidden unknown dependency spec', options: { l3: 'fails-hidden-unknown-dep' as const }, scenario: 'l3-topological-scheduler', failure: 'Hidden specification checks failed' }
  ])('fails protocol or competency violation: $label', async ({ options, scenario, failure }) => {
    const { fetcher } = fixture(options);
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(result.verdict).toBe('fail');
    expect(result.qualified).toBe(false);
    expect(verdictExitCode(result.verdict)).toBe(1);
    const failedTurn = result.turns.find(turn => !turn.passed);
    expect(failedTurn).toMatchObject({ scenario, errorKind: 'model' });
    expect(failedTurn?.failure).toContain(failure);
  });

  it('passes when a streamed tool call carries null IDs on continuation chunks', async () => {
    const { fetcher } = fixture({ l1: 'null-id-continuation' });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(result.turns[0]).toMatchObject({ scenario: 'l1-single-file', toolChoice: 'auto', passed: true, tool: 'read_file' });
    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
  });

  it.each([
    {
      label: 'invalid JSON',
      l1: 'recover-invalid-json' as const,
      badTurnIndex: 0,
      expectedErrorSubstring: 'ERROR: Invalid JSON arguments for read_file (invalid JSON at position 26).',
      expectedArgumentError: 'invalid JSON at position 26'
    },
    {
      label: 'unknown tool name',
      l1: 'recover-unknown-tool' as const,
      badTurnIndex: 0,
      expectedErrorSubstring: 'ERROR: Unknown tool "delete_repo". Available tools: read_file, apply_edit, run_tests.',
      expectedArgumentError: 'unknown tool'
    },
    {
      label: 'hallucinated {old_line, new_line} schema',
      l1: 'recover-schema-hallucinated-lines' as const,
      badTurnIndex: 1,
      expectedErrorSubstring: 'ERROR: Invalid arguments for apply_edit:',
      expectedArgumentError: '/ required:'
    },
    {
      label: 'nested {replacement: {old_text, new_text}} schema',
      l1: 'recover-schema-nested-replacement' as const,
      badTurnIndex: 1,
      expectedErrorSubstring: 'ERROR: Invalid arguments for apply_edit:',
      expectedArgumentError: '/ required:'
    }
  ])('returns harness-style tool error feedback and passes when the model self-corrects after $label', async ({ l1, badTurnIndex, expectedErrorSubstring, expectedArgumentError }) => {
    const { fetcher, requests } = fixture({ l1 });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(result.turns[badTurnIndex]).toMatchObject({
      scenario: 'l1-single-file',
      passed: true
    });
    expect(result.turns[badTurnIndex].argumentError).toContain(expectedArgumentError);

    const nextReq = requests[badTurnIndex + 1];
    const lastToolMsg = nextReq.messages.filter(msg => msg.role === 'tool').at(-1);
    expect(lastToolMsg?.content).toContain(expectedErrorSubstring);

    if (l1 === 'recover-invalid-json') {
      const assistantWithBadJson = nextReq.messages.find(msg => msg.role === 'assistant' && msg.tool_calls?.length);
      expect(assistantWithBadJson?.tool_calls?.[0]?.function.arguments).toBe('{}');
    }
  });

  it('handles multi-call mixed valid/invalid turns, sanitizes invalid JSON in history, and passes', async () => {
    const { fetcher, requests } = fixture({ l1: 'recover-mixed-multi-call' });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(result.turns[0]).toMatchObject({
      scenario: 'l1-single-file',
      passed: true,
      tool: 'read_file,apply_edit',
      argumentError: 'invalid JSON at position 26'
    });

    const secondReq = requests[1];
    const assistantMsg = secondReq.messages.find(msg => msg.role === 'assistant');
    expect(assistantMsg?.tool_calls).toHaveLength(2);
    expect(JSON.parse(assistantMsg!.tool_calls![0].function.arguments)).toEqual({ path: 'src/ranges.js', start_line: 1, end_line: 30 });
    expect(assistantMsg?.tool_calls?.[1]?.function.arguments).toBe('{}');

    const toolMsgs = secondReq.messages.filter(msg => msg.role === 'tool');
    expect(toolMsgs.map(msg => msg.tool_call_id)).toEqual(['call-good', 'call-bad']);
    expect(toolMsgs[0].content).toContain('1: /**');
    expect(toolMsgs[1].content).toContain('ERROR: Invalid JSON arguments for apply_edit (invalid JSON at position 26).');
  });

  it.each([
    { label: 'array []', l1: 'recover-non-object-array' as const, raw: '[]' },
    { label: 'null', l1: 'recover-non-object-null' as const, raw: 'null' }
  ])('replays non-object JSON $label as {} in history while retaining original report diagnostics', async ({ l1, raw }) => {
    const { fetcher, requests } = fixture({ l1 });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(result.turns[0]).toMatchObject({
      scenario: 'l1-single-file',
      passed: true,
      tool: 'apply_edit',
      bodyExcerpt: raw,
      argumentError: '/ type: must be object'
    });
    expect(result.turns[0].argumentErrors).toEqual({
      'call-non-obj': {
        tool: 'apply_edit',
        bodyExcerpt: raw,
        argumentError: '/ type: must be object'
      }
    });

    const assistantMsg = requests[1].messages.find(msg => msg.role === 'assistant');
    expect(assistantMsg?.tool_calls?.[0]?.function.arguments).toBe('{}');
    const toolMsg = requests[1].messages.find(msg => msg.role === 'tool');
    expect(toolMsg?.content).toContain('ERROR: Invalid arguments for apply_edit: / type: must be object.');
  });

  it('preserves bounded diagnostic evidence per call ID when multiple bad calls occur in one turn', async () => {
    const { fetcher, requests } = fixture({ l1: 'recover-multiple-bad-calls' });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.verdict).toBe('pass');
    expect(result.qualified).toBe(true);
    expect(result.turns[0]).toMatchObject({
      scenario: 'l1-single-file',
      passed: true,
      tool: 'read_file,apply_edit',
      argumentError: 'invalid JSON at position 616'
    });
    expect(result.turns[0].argumentErrors).toEqual({
      'call-bad-json': {
        tool: 'read_file',
        bodyExcerpt: `{"path": "src/${'a'.repeat(600)}" "BEYOND_CUTOFF": 1}`.slice(0, 500),
        argumentError: 'invalid JSON at position 616'
      },
      'call-bad-schema': {
        tool: 'apply_edit',
        bodyExcerpt: JSON.stringify({ path: 'src/ranges.js', old_line: 'ranges.sort()', new_line: 'ranges.slice().sort()' }),
        argumentError: "/ required: must have required property 'old_text'"
      }
    });
    expect(JSON.stringify(result)).not.toContain('BEYOND_CUTOFF');

    const toolMsgs = requests[1].messages.filter(msg => msg.role === 'tool');
    expect(toolMsgs.map(msg => msg.tool_call_id)).toEqual(['call-bad-json', 'call-bad-schema']);
    expect(toolMsgs[0].content).toContain('ERROR: Invalid JSON arguments for read_file (invalid JSON at position 616).');
    expect(toolMsgs[1].content).toContain('ERROR: Invalid arguments for apply_edit:');
  });

  it.each([
    { label: 'invalid JSON', l1: 'exhaust-invalid-json' as const, expectedError: 'ERROR: Invalid JSON arguments for read_file' },
    { label: 'hallucinated {old_line, new_line} schema', l1: 'exhaust-schema-hallucinated-lines' as const, expectedError: 'ERROR: Invalid arguments for apply_edit' },
    { label: 'nested {replacement} schema', l1: 'exhaust-schema-nested-replacement' as const, expectedError: 'ERROR: Invalid arguments for apply_edit' },
    { label: 'unknown tool name', l1: 'exhaust-unknown-tool' as const, expectedError: 'ERROR: Unknown tool "delete_repo"' },
    { label: 'mixed valid read and invalid edit', l1: 'exhaust-mixed-valid-read-invalid-edit' as const, expectedError: 'ERROR: Invalid arguments for apply_edit' }
  ])('fails with turn-budget exhaustion when the model never recovers from $label', async ({ l1, expectedError }) => {
    const { fetcher, requests } = fixture({ l1 });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });

    expect(result.verdict).toBe('fail');
    expect(result.qualified).toBe(false);
    expect(verdictExitCode(result.verdict)).toBe(1);
    expect(result.scenarios).toEqual([
      {
        name: 'l1-single-file',
        verdict: 'fail',
        ...(l1 === 'exhaust-mixed-valid-read-invalid-edit' ? { usableToolCalls: 8, firstUsefulToolMs: expect.any(Number) } : {}),
        turns: 8,
        failure: 'Exceeded turn budget without completing task',
        errorKind: 'model'
      }
    ]);
    expect(result.turns).toHaveLength(8);
    expect(result.turns.slice(0, 7).every(turn => turn.passed)).toBe(true);
    expect(result.turns.at(-1)).toMatchObject({
      scenario: 'l1-single-file',
      turn: 8,
      passed: false,
      errorKind: 'model',
      failure: 'Exceeded turn budget without completing task'
    });
    const lastReqToolMsgs = requests.at(-1)?.messages.filter(msg => msg.role === 'tool') ?? [];
    expect(lastReqToolMsgs.at(-1)?.content).toContain(expectedError);
    if (l1 === 'exhaust-mixed-valid-read-invalid-edit') {
      expect(lastReqToolMsgs).toHaveLength(14);
      const lastPair = lastReqToolMsgs.slice(-2);
      expect(lastPair.map(msg => msg.tool_call_id)).toEqual(['call-read-7', 'call-edit-7']);
      expect(lastPair[0].content).toContain('1: /**');
      expect(lastPair[1].content).toContain(expectedError);
    }
  });

  it.each([
    {
      label: 'schema violation',
      l1: 'bad-args' as const,
      excerpt: JSON.stringify({ path: 'src/ranges.js', start_line: 0, end_line: 30 }),
      argumentError: '/start_line minimum: must be >= 1'
    },
    {
      label: 'schema violation over 500 characters',
      l1: 'long-bad-args' as const,
      excerpt: JSON.stringify({ path: `src/${'a'.repeat(600)}BEYOND_CUTOFF.ts`, start_line: 0, end_line: 30 }).slice(0, 500),
      argumentError: '/start_line minimum: must be >= 1'
    },
    {
      label: 'invalid JSON',
      l1: 'invalid-json' as const,
      excerpt: '{"path": "src/ranges.js", ',
      argumentError: 'invalid JSON at position 26'
    },
    {
      label: 'invalid JSON whose quoted text looks like a parse position',
      l1: 'quoted-position' as const,
      excerpt: '! at position 9',
      argumentError: 'invalid JSON'
    },
    {
      label: 'invalid JSON over 500 characters without a parse position',
      l1: 'long-invalid-json' as const,
      excerpt: `{"path": "src/${'a'.repeat(600)}", "old_text": function BEYOND_CUTOFF() {}}`.slice(0, 500),
      argumentError: 'invalid JSON'
    },
    {
      label: 'invalid JSON over 500 characters with a parse position',
      l1: 'truncated-long-json' as const,
      excerpt: `{"path": "src/${'a'.repeat(600)}" "BEYOND_CUTOFF": 1}`.slice(0, 500),
      argumentError: 'invalid JSON at position 616'
    }
  ])('records the bounded tool name, argument excerpt, and failing check on $label', async ({ l1, excerpt, argumentError }) => {
    const { fetcher } = fixture({ l1 });
    const result = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(result.verdict).toBe('fail');
    expect(result.turns[0]).toMatchObject({
      scenario: 'l1-single-file',
      passed: true,
      tool: 'read_file',
      bodyExcerpt: excerpt,
      argumentError
    });
    expect(result.turns[0].bodyExcerpt.length).toBeLessThanOrEqual(500);
    expect(result.turns.at(-1)).toMatchObject({
      scenario: 'l1-single-file',
      passed: false,
      errorKind: 'model',
      failure: 'Exceeded turn budget without completing task'
    });
    // No argument text past the cutoff may reach the report through any field.
    expect(JSON.stringify(result)).not.toContain('BEYOND_CUTOFF');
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

  it.each([
    {
      label: 'terminal length frame with no output delta',
      stream: `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
      finishReason: 'length',
      failure: 'Response truncated at max_tokens without content or tool call'
    },
    {
      label: 'terminal length frame after an ID-only tool fragment',
      stream: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-frag', type: 'function' }] } }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`,
      finishReason: 'length',
      failure: 'Response truncated at max_tokens during tool call'
    },
    {
      label: 'empty stop frame with no output delta',
      stream: `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      finishReason: 'stop',
      failure: 'Expected a text reply or a function tool call'
    },
    {
      label: 'tool_calls finish without a call',
      stream: `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
      finishReason: 'tool_calls',
      failure: 'Expected a text reply or a function tool call'
    },
    {
      label: 'tool_calls finish after an ID-only tool fragment',
      stream: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-frag', type: 'function' }] } }] })}\n\n`
        + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`,
      finishReason: 'tool_calls',
      failure: 'Tool call has no function name or arguments'
    }
  ])('fails fast without retry on $label', async ({ stream, finishReason, failure }) => {
    let attempts = 0;
    const fetcher = async () => {
      attempts += 1;
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
    };
    const report = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(attempts).toBe(1);
    expect(report.verdict).toBe('fail');
    expect(report.qualified).toBe(false);
    expect(verdictExitCode(report.verdict)).toBe(1);
    expect(report.turns[0]).toMatchObject({
      attempts: 1,
      finishReason,
      errorKind: 'model',
      failure
    });
  });

  it('keeps retrying streams that end without a terminal finish_reason', async () => {
    let attempts = 0;
    const fetcher = async () => {
      attempts += 1;
      return new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-frag', type: 'function' }] } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
    };
    const report = await qualifyToolRoute({ baseUrl: 'https://fixture.example/v1', model: 'fixture', fetcher, sleep: noSleep });
    expect(attempts).toBe(3);
    expect(report.verdict).toBe('inconclusive');
    expect(report.qualified).toBe(false);
    expect(verdictExitCode(report.verdict)).toBe(2);
    expect(report.turns[0]).toMatchObject({
      attempts: 3,
      finishReason: null,
      errorKind: 'transient',
      failure: 'No content, reasoning, or tool delta'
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
      // 1. Reproduction w6-3: infinite loop inside untrusted code triggers VM timeoutMs quickly instead of hanging until wallTimeoutMs SIGKILL.
      const loopStarted = performance.now();
      const loopResult = runVirtualTestCode(
        { 'src/loop.js': 'module.exports = { run() { while (true) {} } };' },
        'tests/loop.test.js',
        'const { run } = require("../src/loop.js"); test("hangs", () => { run(); });',
        false,
        { timeoutMs: 150, wallTimeoutMs: 4000 }
      );
      const loopElapsedMs = performance.now() - loopStarted;
      expect(loopResult.passed).toBe(false);
      expect(loopResult.failures[0]).toMatch(/Script execution timed out after 150ms/);
      expect(loopElapsedMs).toBeLessThan(2000);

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

describe('native round-trip diagnostic', () => {
  const options = { baseUrl: 'http://127.0.0.1:8788/v1', nativeCheck: true, source: 'alternate' };

  async function run(scenario = 'pass') {
    const requests: (ProbeRequest & { model: string })[] = [];
    const headers: Headers[] = [];
    const fetcher = async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      requests.push(request);
      headers.push(new Headers(init.headers));
      const first = requests.length === 1;
      const order = request.messages[0].content.match(/order ([a-f0-9]+)/)[1];
      const response = first && scenario !== 'text'
        ? reply({ tool_calls: [{ index: 0, id: 'check-1', type: 'function', function: {
          name: 'lookup_order', arguments: JSON.stringify({ order_id: scenario === 'wrong' ? 'unknown' : order })
        } }] }, 'tool_calls')
        : reply({ content: first || scenario === 'guess' ? 'order delivered' : JSON.parse(request.messages[2].content).tracking_number });
      response.headers.set('X-Grunt-Source', scenario === 'fallback' ? 'other' : options.source);
      response.headers.set('X-Grunt-Model', scenario === 'rotate' && !first ? 'different' : 'fixture-model');
      response.headers.set('X-Grunt-Adapter-SHA256', 'a'.repeat(64));
      return response;
    };
    const report = await qualifyToolRoute({ ...options, fetcher });
    return { requests, headers, report };
  }

  it('pins both turns and verifies a fresh tool result without granting admission', async () => {
    const { requests, headers, report } = await run();
    expect(report).toMatchObject({ suite: 'native-round-trip-v1', verdict: 'pass', qualified: false, attestedModel: 'fixture-model' });
    expect(requests.map(r => r.model)).toEqual(['alternate', 'alternate']);
    expect(headers.map(h => h.get('X-Grunt-Qualify'))).toEqual(['1', '1']);
    expect(requests[0]?.messages).toEqual([{ role: 'user', content: expect.not.stringContaining('lookup_order') }]);
    expect(requests[0]?.tools[0]?.function.name).toBe('lookup_order');
    expect(requests[1]?.messages[2]).toMatchObject({ role: 'tool', tool_call_id: 'check-1' });
    expect(JSON.stringify(report)).not.toContain('tracking_number');
  });

  it.each(['text', 'wrong', 'guess', 'fallback', 'rotate'])('rejects %s', async scenario => {
    const { report } = await run(scenario);
    expect(report).toMatchObject({ verdict: 'fail', qualified: false });
  });

  it('refuses automatic routing and never retries or reports upstream error text', async () => {
    const fetcher = vi.fn(async () => Response.json({ error: { code: 'private-error', message: 'private-message' } }, { status: 429 }));
    await expect(qualifyToolRoute({ ...options, source: 'grunt', fetcher })).rejects.toThrow('explicit Grunt source');
    const report = await qualifyToolRoute({ ...options, fetcher });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(report.verdict).toBe('inconclusive');
    expect(report.turns[0]).toMatchObject({ httpStatus: 429, stage: 'call', passed: false });
    expect(JSON.stringify(report)).not.toContain('private');
  });
});

describe('reviewed fallback windows', () => {
  const baseUrl = 'http://127.0.0.1:8788/v1';
  const now = () => 1_000_000;
  const leader = { source: 'primary', gateway: 'a' };
  const route = { source: 'first', gateway: 'b', model: 'reviewed', zeroCost: true, validUntil: now() + 60_000 };
  const second = { ...route, source: 'second' };
  const ready = { model: route.model, state: 'ready', active: 0, routable: true, supportsFunctionTools: true, toolRoutable: true };
  const plan = { leader, routes: [route] };
  const options = { baseUrl, plan, now, execute: true };
  function daemon({ status = (_count: number) => ({}), fault = '', coding = fixture() } = {}) {
    const posted: string[] = [];
    const fetcher = async (url: string, init?: RequestInit) => {
      if (url === baseUrl + '/status') return Response.json({ version: 1, updatedAt: now(), sources: [
        { id: 'primary', ...ready, retryAt: now() + 10_000 },
        { id: 'first', ...ready, ...status(posted.length) }, { id: 'second', ...ready }
      ] });
      const request = JSON.parse(String(init?.body));
      posted.push(request.model);
      if (fault === 'limit') return Response.json({ error: { code: 'private' } }, { status: 429 });
      const native = request.tools[0].function.name === 'lookup_order';
      const response = native
        ? request.messages.length === 1
          ? reply({ tool_calls: [{ index: 0, id: 'one', type: 'function', function: {
            name: 'lookup_order', arguments: JSON.stringify({ order_id: request.messages[0].content.match(/order ([a-f0-9]+)/)[1] })
          } }] }, 'tool_calls')
          : reply({ content: JSON.parse(request.messages[2].content).tracking_number })
        : await coding.fetcher(url, init);
      if (fault !== 'missing' || native) response.headers.set('x-grunt-model', fault === 'rotate' ? 'unexpected' : route.model);
      response.headers.set('x-grunt-source', request.model);
      response.headers.set('x-grunt-adapter-sha256', (!native && fault === 'change' ? 'b' : 'a').repeat(64));
      return response;
    };
    return { fetcher, posted, coding };
  }

  it('previews eligible routes without sending inference and treats missing dependencies as unknown', async () => {
    const { fetcher, posted } = daemon();
    const report = await qualifyFallbacks({ baseUrl, plan, now, fetcher });
    expect(report).toMatchObject({ execute: false, verdict: 'inconclusive', redundancyCredit: 0,
      results: [{ dependencies: [{ source: 'primary', shared: [], unknown: ['account', 'quota'] }] }] });
    expect(posted).toEqual([]);
  });

  it.each(['reviewed', 'unlisted', 'changed'])('requires the exact reviewed fixed-route alias (%s)', async mode => {
    const alias = 'deepseek-v4.1-flash';
    const target = { ...route, source: 'tokenharbor', model: 'deepseek-v4.1-flash:free',
      servedModel: mode === 'unlisted' ? 'unknown-model' : alias };
    const fixtureDaemon = daemon();
    const fetcher = async (url: string, init?: RequestInit) => {
      if (url.endsWith('/status')) return Response.json({ version: 1, updatedAt: now(), sources: [
        { id: target.source, ...ready, model: target.model }
      ] });
      const response = await fixtureDaemon.fetcher(url, init);
      response.headers.set('x-grunt-model', mode === 'changed' && fixtureDaemon.posted.length > 1 ? target.model : alias);
      return response;
    };
    const result = await qualifyFallbacks({ ...options, plan: { leader, routes: [target] }, fetcher });
    if (mode === 'reviewed') expect(result.results[0]).toMatchObject({ model: alias, verifiedTasks: 3, verdict: 'pass' });
    if (mode === 'unlisted') expect(result.results[0]).toMatchObject({ blocked: 'served-model-unconfirmed', requests: 0 });
    if (mode === 'changed') expect(result.results[0]).toMatchObject({ verdict: 'fail', requests: 2 });
  });

  it('executes both pinned suites, spaces every request, and only counts hidden successes', async () => {
    const { fetcher, posted, coding } = daemon();
    const sleep = vi.fn(noSleep);
    const report = await qualifyFallbacks({ ...options, fetcher, cooldownMs: 2000, sleep });
    expect(report).toMatchObject({ verdict: 'pass', redundancyCredit: 0, results: [{
      verifiedTasks: 3, model: 'reviewed', adapterSha256: 'a'.repeat(64),
      native: { usableToolCalls: 1 }, leaderStates: [{ state: 'hold' }]
    }] });
    expect(report.results[0].coding.tasks.every(task => task.usableToolCalls > 0 && task.firstUsefulToolMs >= 0)).toBe(true);
    expect(posted.every(id => id === 'first')).toBe(true);
    expect(coding.requests.every(req => !/read_file|apply_edit|run_tests|bail:/.test(req.messages[0].content))).toBe(true);
    expect(sleep).toHaveBeenCalledTimes(posted.length - 1);
    expect(JSON.stringify(report)).not.toMatch(/tracking_number|mergeRanges/);
  });

  it('compares separate windows without awarding redundancy or mixing changed models', async () => {
    const { fetcher } = daemon();
    const run = await qualifyFallbacks({ ...options, fetcher });
    const first = { ...run, startedAt: 10, endedAt: 20 };
    const again = { ...run, startedAt: 30, endedAt: 40 };
    const changed = { ...run, startedAt: 50, endedAt: 60, results: [{ ...run.results[0], model: 'new',
      dependencies: [{ source: 'primary', shared: [], unknown: [] }], leaderStates: [{ at: 52, state: 'ready' }] }] };
    const alias = { ...run, startedAt: 70, endedAt: 80, results: [{ ...run.results[0],
      dependencies: [{ source: 'primary', shared: ['quota'], unknown: [] }] }] };
    expect(() => compareFallbackWindows([first, first])).toThrow('non-overlapping');
    expect(compareFallbackWindows([again, first, changed, alias])).toMatchObject({
      windows: 4, redundancyCredit: 0, results: [
        { passes: 3, passesDuringLeaderHold: 3, verifiedTasks: 9, scopeWindows: { unknown: 2, shared: 1, declaredDistinct: 0 } },
        { passes: 1, passesDuringLeaderHold: 0, scopeWindows: { declaredDistinct: 1 } }
      ]
    });
  });

  it('counts completed tasks before a hidden failure and sanitizes the evidence', async () => {
    const { fetcher } = daemon({ coding: fixture({ l2: 'fails-hidden-shared-keys' }) });
    const report = await qualifyFallbacks({ ...options, fetcher });
    expect(report).toMatchObject({ verdict: 'fail', results: [{ verifiedTasks: 1, coding: { verdict: 'fail' } }] });
    expect(JSON.stringify(report)).not.toContain('Hidden specification');
  });

  it.each([
    [{ zeroCost: false }, {}, 'free-review-required'],
    [{ validUntil: now() }, {}, 'free-review-required'],
    [{ model: 'other' }, {}, 'model-unconfirmed'],
    [{ gateway: 'a' }, {}, 'shared-hold'],
    [{}, { retryAt: now() + 1 }, 'hold'],
    [{}, { toolRetryAt: now() + 1 }, 'hold'],
    [{}, { toolRoutable: false }, 'unavailable']
  ] as const)('skips a blocked route %j %j', async (changes, row, blocked) => {
    const { fetcher, posted } = daemon({ status: () => row });
    const report = await qualifyFallbacks({ ...options, plan: { leader, routes: [{ ...route, ...changes }] }, fetcher });
    expect(report.results[0].blocked).toBe(blocked);
    expect(posted).toEqual([]);
  });

  it('checks status again after native success and stops at a fresh hold', async () => {
    const { fetcher, posted } = daemon({ status: count => count === 2 ? { toolRetryAt: now() + 1 } : {} });
    const report = await qualifyFallbacks({ ...options, fetcher });
    expect(report.results[0]).toMatchObject({ blocked: 'hold', verdict: 'inconclusive', native: { verdict: 'pass' } });
    expect(posted).toHaveLength(2);
  });

  it.each([['rotate', 1, 'unexpected-model'], ['change', 3, 'adapter-changed'], ['missing', 3, 'missing-model']] as const)('stops immediately on %s', async (fault, count, reason) => {
    const { fetcher, posted } = daemon({ fault });
    const report = await qualifyFallbacks({ ...options, fetcher });
    expect(report.verdict).toBe('fail');
    expect(posted).toHaveLength(count);
    expect((report.results[0].coding ?? report.results[0].native).reason).toBe(reason);
  });

  it('observes two rate limits on disjoint declared scopes without assuming independence', async () => {
    const { fetcher, posted } = daemon({ fault: 'limit' });
    const routes = [route, { ...second, gateway: 'c' }];
    const report = await qualifyFallbacks({ ...options, plan: { leader, routes }, fetcher });
    expect(posted).toEqual(['first', 'second']);
    expect(report.results[0].native.reason).toBe('provider-error');
    expect(compareFallbackWindows([{ ...report, endedAt: now() + 1 }]).results).toMatchObject([
      { sameWindowFailures: 1, http429: 1 }, { sameWindowFailures: 1, http429: 1 }
    ]);
  });

  it('never retries a 429 through an alias and continues checking other alternatives', async () => {
    const { fetcher, posted } = daemon({ fault: 'limit' });
    const routes = [route, second, { ...route, source: 'third', gateway: 'c' }];
    const report = await qualifyFallbacks({ ...options, plan: { leader, routes }, fetcher });
    expect(report.results).toMatchObject([{ http429: 1 }, { blocked: 'shared-hold' }, { blocked: 'unconfigured' }]);
    expect(posted).toEqual(['first']);
    expect(JSON.stringify(report)).not.toContain('private');
  });
});
