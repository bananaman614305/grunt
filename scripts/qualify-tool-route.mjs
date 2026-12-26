import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Ajv } from 'ajv';

export const COMPETENCY_SUITE = 'coding-v1';

// Direct API routes stream, so they are timed to the first token. Grunt's tool pipe sends nothing
// until the whole upstream reply is in, so grunt routes are timed on the whole reply.
const DEFAULT_LATENCY_LIMIT_MS = { api: 10_000, grunt: 30_000 };
const turnTimeoutMs = 60_000;
const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRY_WAIT_MS = 120_000;
const MAX_NODE_TIMEOUT_MS = 2 ** 31 - 1;
const SANDBOX_EXEC_TIMEOUT_MS = 1500;
const SANDBOX_WALL_TIMEOUT_MS = 3000;
const SANDBOX_MEMORY_MB = 64;
const SANDBOX_MAX_OUTPUT_BYTES = 256 * 1024;

const string = { type: 'string', minLength: 1 };
const integer = { type: 'integer', minimum: 1 };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const tool = (name, description, parameters) => ({ type: 'function', function: { name, description, parameters } });
const readParameters = object({ path: string, start_line: integer, end_line: integer });
const repairTools = [
  tool('read_file', 'Read an inclusive 1-based range of lines in a repository file.', readParameters),
  tool('apply_edit', 'Replace one exact string in a file.', object({ path: string, old_text: string, new_text: string })),
  tool('run_tests', 'Run named unit test files.', object({ paths: { type: 'array', items: string, minItems: 1 }, bail: { type: 'boolean' } }))
];
const ajv = new Ajv();
const validators = new Map(repairTools.map(({ function: fn }) => [fn.name, ajv.compile(fn.parameters)]));

class ProbeError extends Error {
  constructor(message, errorKind, { retryable = false } = {}) {
    super(message);
    this.name = 'ProbeError';
    this.errorKind = errorKind;
    this.retryable = retryable;
  }
}

function createCodingTasks() {
  return [
    {
      name: 'l1-single-file',
      maxTurns: 8,
      testPath: 'tests/ranges.test.js',
      prompt: [
        'Fix the bugs in `src/ranges.js` so `mergeRanges` matches its JSDoc specification and passes `tests/ranges.test.js`.',
        'Use `read_file` to inspect `src/ranges.js` and `tests/ranges.test.js`, fix `src/ranges.js` with `apply_edit`, and verify with `run_tests` (`bail: false`).',
        'Once `run_tests` passes, stop calling tools and reply with a concise summary of your fix.'
      ].join(' '),
      files: {
        'src/ranges.js': [
          '/**',
          ' * Merge inclusive integer [start, end] ranges (where start <= end).',
          ' * - Must NOT mutate the caller\'s input array or any sub-array.',
          ' * - Returns a new sorted array of disjoint inclusive [start, end] pairs.',
          ' * - Merges overlapping AND immediately adjacent ranges (nextStart <= currentEnd + 1).',
          ' * - Empty input returns [].',
          ' */',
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
          '}',
          '',
          'module.exports = { mergeRanges };'
        ].join('\n'),
        'tests/ranges.test.js': [
          'const { mergeRanges } = require(\'../src/ranges.js\');',
          '',
          'test(\'merges overlapping and adjacent ranges\', () => {',
          '  assertDeepEqual(mergeRanges([[1, 3], [4, 6], [2, 5]]), [[1, 6]]);',
          '});',
          '',
          'test(\'sorts numerically with multi-digit values\', () => {',
          '  assertDeepEqual(mergeRanges([[10, 12], [2, 3], [13, 15]]), [[2, 3], [10, 15]]);',
          '});'
        ].join('\n')
      },
      hiddenTests: [
        'const { mergeRanges } = require(\'../src/ranges.js\');',
        'test(\'handles empty input\', () => {',
        '  assertDeepEqual(mergeRanges([]), []);',
        '});',
        'test(\'does not mutate caller input or sub-arrays\', () => {',
        '  const original = [[5, 8], [1, 4]];',
        '  const snapshot = JSON.stringify(original);',
        '  const result = mergeRanges(original);',
        '  assertDeepEqual(result, [[1, 8]]);',
        '  assertEqual(JSON.stringify(original), snapshot);',
        '});',
        'test(\'merges equal-boundary and negative ranges without shrinking contained ends\', () => {',
        '  assertDeepEqual(mergeRanges([[1, 5], [5, 10], [2, 4]]), [[1, 10]]);',
        '  assertDeepEqual(mergeRanges([[-5, -2], [-1, 0]]), [[-5, 0]]);',
        '});'
      ].join('\n')
    },
    {
      name: 'l2-sliding-window-limiter',
      maxTurns: 10,
      testPath: 'tests/limiter.test.js',
      prompt: [
        'Fix the bugs across `src/window.js` and `src/limiter.js` so the sliding-window rate limiter matches its JSDoc specification and passes `tests/limiter.test.js`.',
        'Read `src/window.js`, `src/limiter.js`, and `tests/limiter.test.js`, apply edits to `src/` files, and verify with `run_tests` (`bail: false`).',
        'Once `run_tests` passes, stop calling tools and reply with a concise summary of your fix.'
      ].join(' '),
      files: {
        'src/window.js': [
          '/**',
          ' * Return only timestamps still active in the sliding window at `nowMs`.',
          ' * A timestamp `t` expires once `nowMs - t >= windowMs`.',
          ' * Timestamps with `nowMs - t < windowMs` remain active.',
          ' */',
          'function pruneWindow(timestamps, nowMs, windowMs) {',
          '  return timestamps.filter(t => nowMs - t <= windowMs);',
          '}',
          '',
          'module.exports = { pruneWindow };'
        ].join('\n'),
        'src/limiter.js': [
          'const { pruneWindow } = require(\'./window.js\');',
          '',
          '/**',
          ' * Create a per-key sliding-window rate limiter.',
          ' * `allow(key, nowMs)`:',
          ' * - Prunes expired timestamps for `key` using `pruneWindow`.',
          ' * - If active count < limit, records `nowMs` and returns { allowed: true, remaining: limit - newCount, retryAfterMs: 0 }.',
          ' * - Otherwise does NOT record `nowMs` and returns { allowed: false, remaining: 0, retryAfterMs },',
          ' *   where `retryAfterMs` is Math.max(1, oldestActive + windowMs - nowMs).',
          ' */',
          'function createLimiter({ limit, windowMs }) {',
          '  const buckets = new Map();',
          '  return {',
          '    allow(key, nowMs) {',
          '      const active = pruneWindow(buckets.get(key) ?? [], nowMs, windowMs);',
          '      if (active.length < limit) {',
          '        active.push(nowMs);',
          '        buckets.set(key, active);',
          '        return { allowed: true, remaining: limit - active.length, retryAfterMs: 0 };',
          '      }',
          '      active.push(nowMs);',
          '      buckets.set(key, active);',
          '      const newest = active[active.length - 1];',
          '      return { allowed: false, remaining: 0, retryAfterMs: Math.max(1, newest + windowMs - nowMs) };',
          '    }',
          '  };',
          '}',
          '',
          'module.exports = { createLimiter };'
        ].join('\n'),
        'tests/limiter.test.js': [
          'const { createLimiter } = require(\'../src/limiter.js\');',
          '',
          'test(\'tracks remaining allowance and rejects with retryAfterMs from oldest active timestamp\', () => {',
          '  const limiter = createLimiter({ limit: 2, windowMs: 1000 });',
          '  assertDeepEqual(limiter.allow(\'k\', 100), { allowed: true, remaining: 1, retryAfterMs: 0 });',
          '  assertDeepEqual(limiter.allow(\'k\', 400), { allowed: true, remaining: 0, retryAfterMs: 0 });',
          '  assertDeepEqual(limiter.allow(\'k\', 500), { allowed: false, remaining: 0, retryAfterMs: 600 });',
          '});',
          '',
          'test(\'allows again at the exact expiry boundary of the oldest timestamp\', () => {',
          '  const limiter = createLimiter({ limit: 1, windowMs: 1000 });',
          '  assertEqual(limiter.allow(\'k\', 100).allowed, true);',
          '  assertEqual(limiter.allow(\'k\', 1099).allowed, false);',
          '  assertDeepEqual(limiter.allow(\'k\', 1100), { allowed: true, remaining: 0, retryAfterMs: 0 });',
          '});'
        ].join('\n')
      },
      hiddenTests: [
        'const { createLimiter } = require(\'../src/limiter.js\');',
        'test(\'rejected calls do not pollute the window\', () => {',
        '  const limiter = createLimiter({ limit: 2, windowMs: 1000 });',
        '  limiter.allow(\'a\', 100);',
        '  limiter.allow(\'a\', 200);',
        '  assertDeepEqual(limiter.allow(\'a\', 900), { allowed: false, remaining: 0, retryAfterMs: 200 });',
        '  assertDeepEqual(limiter.allow(\'a\', 950), { allowed: false, remaining: 0, retryAfterMs: 150 });',
        '  assertDeepEqual(limiter.allow(\'a\', 1100), { allowed: true, remaining: 0, retryAfterMs: 0 });',
        '  assertDeepEqual(limiter.allow(\'a\', 1150), { allowed: false, remaining: 0, retryAfterMs: 50 });',
        '});',
        'test(\'tracks keys independently\', () => {',
        '  const limiter = createLimiter({ limit: 1, windowMs: 1000 });',
        '  assertEqual(limiter.allow(\'alpha\', 100).allowed, true);',
        '  assertEqual(limiter.allow(\'alpha\', 200).allowed, false);',
        '  assertDeepEqual(limiter.allow(\'beta\', 200), { allowed: true, remaining: 0, retryAfterMs: 0 });',
        '});'
      ].join('\n')
    },
    {
      name: 'l3-topological-scheduler',
      maxTurns: 12,
      testPath: 'tests/scheduler.test.js',
      prompt: [
        'Fix the bugs across `src/graph.js` and `src/scheduler.js` so `scheduleTasks` matches its JSDoc specification and passes `tests/scheduler.test.js`.',
        'Read `src/graph.js`, `src/scheduler.js`, and `tests/scheduler.test.js`, apply edits to `src/` files, and verify with `run_tests` (`bail: false`).',
        'Once `run_tests` passes, stop calling tools and reply with a concise summary of your fix.'
      ].join(' '),
      files: {
        'src/graph.js': [
          '/**',
          ' * Build a dependency graph from tasks: Array<{ id: string, deps: string[] }>.',
          ' * - Throws an Error if duplicate task IDs exist.',
          ' * - Throws an Error if any task references an unknown dependency ID.',
          ' * - Deduplicates repeated entries in a task\'s `deps` array.',
          ' * - Returns { indegree: Map<string, number>, dependents: Map<string, string[]> }.',
          ' */',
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
          '}',
          '',
          'module.exports = { buildGraph };'
        ].join('\n'),
        'src/scheduler.js': [
          'const { buildGraph } = require(\'./graph.js\');',
          '',
          '/**',
          ' * Schedule tasks in deterministic topological order.',
          ' * - Uses buildGraph(tasks).',
          ' * - Whenever multiple tasks are simultaneously ready (indegree === 0),',
          ' *   always pick the lexicographically smallest task ID first (a < b ? -1 : a > b ? 1 : 0).',
          ' * - Throws an Error whose message contains "cycle" if any cycle exists (including self-dependencies).',
          ' * - Empty input returns [].',
          ' */',
          'function scheduleTasks(tasks) {',
          '  const { indegree, dependents } = buildGraph(tasks);',
          '  const ready = [];',
          '  for (const [id, degree] of indegree) {',
          '    if (degree === 0) ready.push(id);',
          '  }',
          '  const order = [];',
          '  while (ready.length) {',
          '    const current = ready.shift();',
          '    order.push(current);',
          '    for (const next of dependents.get(current)) {',
          '      const remaining = indegree.get(next) - 1;',
          '      indegree.set(next, remaining);',
          '      if (remaining === 0) ready.push(next);',
          '    }',
          '  }',
          '  return order;',
          '}',
          '',
          'module.exports = { scheduleTasks };'
        ].join('\n'),
        'tests/scheduler.test.js': [
          'const { scheduleTasks } = require(\'../src/scheduler.js\');',
          '',
          'test(\'schedules a diamond DAG with lexicographical tie-breaking\', () => {',
          '  const order = scheduleTasks([',
          '    { id: \'deploy\', deps: [\'lint\', \'build\'] },',
          '    { id: \'lint\', deps: [\'install\'] },',
          '    { id: \'build\', deps: [\'install\'] },',
          '    { id: \'install\', deps: [] }',
          '  ]);',
          '  assertDeepEqual(order, [\'install\', \'build\', \'lint\', \'deploy\']);',
          '});',
          '',
          'test(\'deduplicates repeated dependencies\', () => {',
          '  const order = scheduleTasks([',
          '    { id: \'b\', deps: [\'a\', \'a\'] },',
          '    { id: \'a\', deps: [] }',
          '  ]);',
          '  assertDeepEqual(order, [\'a\', \'b\']);',
          '});',
          '',
          'test(\'throws an error mentioning cycle on cyclic dependencies\', () => {',
          '  assertThrows(() => scheduleTasks([',
          '    { id: \'a\', deps: [\'b\'] },',
          '    { id: \'b\', deps: [\'a\'] }',
          '  ]), /cycle/i);',
          '});'
        ].join('\n')
      },
      hiddenTests: [
        'const { buildGraph } = require(\'../src/graph.js\');',
        'const { scheduleTasks } = require(\'../src/scheduler.js\');',
        'test(\'returns empty array for empty tasks\', () => {',
        '  assertDeepEqual(scheduleTasks([]), []);',
        '});',
        'test(\'throws on unknown dependency ID\', () => {',
        '  assertThrows(() => buildGraph([{ id: \'a\', deps: [\'missing\'] }]));',
        '});',
        'test(\'throws on duplicate task IDs\', () => {',
        '  assertThrows(() => buildGraph([{ id: \'a\', deps: [] }, { id: \'a\', deps: [] }]));',
        '});',
        'test(\'throws cycle error on self-dependency\', () => {',
        '  assertThrows(() => scheduleTasks([{ id: \'self\', deps: [\'self\'] }]), /cycle/i);',
        '});',
        'test(\'picks lexicographically smallest ready task at every step\', () => {',
        '  const order = scheduleTasks([',
        '    { id: \'c\', deps: [] },',
        '    { id: \'b\', deps: [] },',
        '    { id: \'a\', deps: [\'b\'] }',
        '  ]);',
        '  assertDeepEqual(order, [\'b\', \'a\', \'c\']);',
        '});'
      ].join('\n')
    }
  ];
}

function normalizeVirtualPath(path) {
  return path.replace(/^\.\//, '').replace(/\/+/g, '/');
}

const SANDBOX_RUNNER_SCRIPT = `
'use strict';
const vm = require('node:vm');
const outerJsonStringify = JSON.stringify;
const outerJsonParse = JSON.parse;
const outerObjectIs = Object.is;
const outerIsArray = Array.isArray;
const outerOwnKeys = Reflect.ownKeys;
const outerReflectApply = Reflect.apply;
const outerHasOwn = Object.prototype.hasOwnProperty;
const outerError = Error;
for (const key of ['fetch', 'WebSocket', 'XMLHttpRequest', 'EventSource']) {
  try { delete globalThis[key]; } catch {}
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { raw += chunk; });
process.stdin.on('end', () => {
  const payload = outerJsonParse(raw);
  const files = Object.assign(Object.create(null), payload.files);
  const testPath = String(payload.testPath);
  const testCode = String(payload.testCode);
  const bail = Boolean(payload.bail);
  const timeoutMs = Number(payload.timeoutMs) || 1500;

  const normalizePath = p => String(p).replace(/^\\.\\//, '').replace(/\\/+/g, '/');
  const resolveImport = (fromPath, specifier) => {
    const baseParts = normalizePath(fromPath).split('/').slice(0, -1);
    for (const part of String(specifier).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!baseParts.length) throw new outerError('Import escapes virtual workspace: ' + specifier);
        baseParts.pop();
      } else {
        baseParts.push(part);
      }
    }
    const resolved = baseParts.join('/');
    return resolved.endsWith('.js') ? resolved : resolved + '.js';
  };

  // Run untrusted edits inside a separate VM realm so they cannot mutate the
  // trusted test harness's globals, primordials, or assertion state.
  const untrustedCtx = vm.createContext(Object.create(null));
  const untrustedPrimordials = vm.runInContext(\`({
    jsonParse: JSON.parse,
    isArray: Array.isArray,
    ownKeys: Reflect.ownKeys,
    getDesc: Object.getOwnPropertyDescriptor,
    toString: Object.prototype.toString,
    mapEntries: Map.prototype.entries
  })\`, untrustedCtx);

  const untrustedCallInvoker = vm.runInContext(\`(function() {
    'use strict';
    const apply = Reflect.apply;
    let pending = null;
    Object.defineProperty(globalThis, '__grunt_run_call__', {
      value() {
        const call = pending;
        pending = null;
        return apply(call[0], call[1], call[2]);
      },
      writable: false,
      configurable: false,
      enumerable: false
    });
    return function setCall(fn, thisArg, args) { pending = [fn, thisArg, args]; };
  })()\`, untrustedCtx, { filename: 'untrusted-invoker.js' });

  const untrustedFilesJson = outerJsonStringify(files);
  const untrustedLoader = vm.runInContext(\`(function() {
    'use strict';
    const hasOwn = Object.prototype.hasOwnProperty;
    const Fn = Function;
    const Err = Error;
    const Str = String;
    const apply = Reflect.apply;
    const strStartsWith = String.prototype.startsWith;
    const strEndsWith = String.prototype.endsWith;
    const strReplace = String.prototype.replace;
    const strSplit = String.prototype.split;
    const arrSlice = Array.prototype.slice;
    const arrPush = Array.prototype.push;
    const arrPop = Array.prototype.pop;
    const arrJoin = Array.prototype.join;
    const mapHas = Map.prototype.has;
    const mapGet = Map.prototype.get;
    const mapSet = Map.prototype.set;
    const files = Object.assign(Object.create(null), JSON.parse(\${outerJsonStringify(untrustedFilesJson)}));
    const normalizePath = p => apply(strReplace, apply(strReplace, Str(p), [/^\\\\.\\\\//, '']), [/\\\\/+/g, '/']);
    const resolveImport = (fromPath, specifier) => {
      const baseParts = apply(arrSlice, apply(strSplit, normalizePath(fromPath), ['/']), [0, -1]);
      for (const part of apply(strSplit, Str(specifier), ['/'])) {
        if (!part || part === '.') continue;
        if (part === '..') {
          if (!baseParts.length) throw new Err('Import escapes virtual workspace: ' + specifier);
          apply(arrPop, baseParts, []);
        } else {
          apply(arrPush, baseParts, [part]);
        }
      }
      const resolved = apply(arrJoin, baseParts, ['/']);
      return apply(strEndsWith, resolved, ['.js']) ? resolved : resolved + '.js';
    };
    const cache = new Map();
    const loadModule = targetPath => {
      const normalized = normalizePath(targetPath);
      if (apply(mapHas, cache, [normalized])) return apply(mapGet, cache, [normalized]).exports;
      if (!apply(hasOwn, files, [normalized])) throw new Err('Module not found: ' + normalized);
      const mod = { exports: {} };
      apply(mapSet, cache, [normalized, mod]);
      const localRequire = specifier => {
        if (!apply(strStartsWith, Str(specifier), ['.'])) throw new Err('External module imports are not allowed: ' + specifier);
        return loadModule(resolveImport(normalized, specifier));
      };
      const fn = new Fn('exports', 'require', 'module', files[normalized]);
      apply(fn, undefined, [mod.exports, localRequire, mod]);
      return mod.exports;
    };
    return loadModule;
  })()\`, untrustedCtx, { filename: 'untrusted-loader.js' });

  // Pure structural snapshot / clone using captured primordials (immune to untrusted toJSON or JSON.stringify).
  function cloneFromUntrusted(value, depth = 0) {
    if (depth > 32) throw new outerError('Return value nesting depth exceeded');
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'boolean' || t === 'number' || t === 'string') return value;
    if (t === 'function') return wrapUntrustedFn(value, undefined);
    if (t !== 'object') return undefined;
    if (untrustedPrimordials.isArray(value)) {
      const out = [];
      for (let i = 0; i < value.length; i += 1) {
        const desc = untrustedPrimordials.getDesc(value, i);
        out.push(desc && 'value' in desc ? cloneFromUntrusted(desc.value, depth + 1) : undefined);
      }
      return out;
    }
    const tag = outerReflectApply(untrustedPrimordials.toString, value, []);
    if (tag === '[object Map]') {
      const out = new Map();
      const iter = outerReflectApply(untrustedPrimordials.mapEntries, value, []);
      for (const pair of iter) {
        out.set(cloneFromUntrusted(pair[0], depth + 1), cloneFromUntrusted(pair[1], depth + 1));
      }
      return out;
    }
    const out = Object.create(null);
    for (const key of untrustedPrimordials.ownKeys(value)) {
      if (typeof key !== 'string') continue;
      const desc = untrustedPrimordials.getDesc(value, key);
      if (!desc || !desc.enumerable || !('value' in desc)) continue;
      out[key] = typeof desc.value === 'function'
        ? wrapUntrustedFn(desc.value, value)
        : cloneFromUntrusted(desc.value, depth + 1);
    }
    return out;
  }

  function invokeInUntrusted(fn, thisArg, args) {
    untrustedCallInvoker(fn, thisArg, args);
    return vm.runInContext('__grunt_run_call__()', untrustedCtx, { filename: 'untrusted-call.js', timeout: timeoutMs });
  }

  function extractUntrustedErrorMessage(err) {
    if (typeof err === 'string') return err;
    if (err && typeof err === 'object') {
      const desc = untrustedPrimordials.getDesc(err, 'message');
      if (desc && 'value' in desc && typeof desc.value === 'string') return desc.value;
    }
    return 'Untrusted code threw an error';
  }

  function wrapUntrustedFn(fn, thisArg) {
    return function wrappedUntrusted(...args) {
      const clonedArgs = args.map(arg => arg === undefined ? undefined : untrustedPrimordials.jsonParse(outerJsonStringify(arg)));
      const beforeSnapshots = args.map((arg, index) => outerIsArray(arg) ? outerJsonStringify(cloneFromUntrusted(clonedArgs[index])) : null);
      let rawResult;
      try {
        rawResult = invokeInUntrusted(fn, thisArg, clonedArgs);
      } catch (err) {
        throw new outerError(extractUntrustedErrorMessage(err));
      }
      for (let i = 0; i < args.length; i += 1) {
        if (beforeSnapshots[i] !== null) {
          const after = cloneFromUntrusted(clonedArgs[i]);
          if (outerJsonStringify(after) !== beforeSnapshots[i] && outerIsArray(after)) {
            args[i].splice(0, args[i].length, ...after);
          }
        }
      }
      return cloneFromUntrusted(rawResult);
    };
  }

  function canonicalJson(value) {
    if (value instanceof Map) {
      const entries = [];
      for (const [k, v] of value.entries()) entries.push([k, v]);
      return outerJsonStringify({ __map: entries });
    }
    if (value && typeof value === 'object' && !outerIsArray(value)) {
      const ordered = {};
      for (const key of outerOwnKeys(value).filter(k => typeof k === 'string').sort()) {
        if (outerHasOwn.call(value, key)) ordered[key] = value[key];
      }
      return outerJsonStringify(ordered);
    }
    return outerJsonStringify(value);
  }

  const cases = [];
  const assertEqual = (actual, expected, detail) => {
    if (!outerObjectIs(actual, expected)) {
      throw new outerError(detail ?? ('Expected ' + outerJsonStringify(expected) + ', got ' + outerJsonStringify(actual)));
    }
  };
  const assertDeepEqual = (actual, expected, detail) => {
    const a = canonicalJson(actual);
    const b = canonicalJson(expected);
    if (a !== b) throw new outerError(detail ?? ('Expected ' + b + ', got ' + a));
  };
  const assertThrows = (fn, pattern) => {
    let threw = false, thrown;
    try { fn(); } catch (error) { threw = true; thrown = error; }
    if (!threw) throw new outerError('Expected function to throw an error');
    const msg = thrown && typeof thrown.message === 'string' ? thrown.message : String(thrown);
    if (pattern && !pattern.test(msg)) throw new outerError('Expected error matching ' + pattern + ', got: ' + msg);
  };
  const testRequire = specifier => {
    if (!String(specifier).startsWith('.')) throw new outerError('External module imports are not allowed: ' + specifier);
    const target = resolveImport(testPath, specifier);
    const exportsObj = invokeInUntrusted(untrustedLoader, undefined, [target]);
    return cloneFromUntrusted(exportsObj);
  };
  const test = (name, fn) => { cases.push({ name: String(name), fn }); };

  try {
    const runner = new Function('require', 'test', 'assertEqual', 'assertDeepEqual', 'assertThrows', testCode);
    runner(testRequire, test, assertEqual, assertDeepEqual, assertThrows);
  } catch (error) {
    process.stdout.write(outerJsonStringify({ passed: false, passedCount: 0, total: 1, failures: ['load error: ' + (error && error.message ? error.message : String(error))] }));
    return;
  }

  let passedCount = 0;
  const failures = [];
  for (const entry of cases) {
    try {
      entry.fn();
      passedCount += 1;
    } catch (error) {
      failures.push(entry.name + ': ' + (error && error.message ? error.message : String(error)));
      if (bail) break;
    }
  }
  process.stdout.write(outerJsonStringify({ passed: failures.length === 0 && cases.length > 0, passedCount, total: cases.length, failures }));
});
`;

const STANDARD_LIB_DIRS = ['/usr/lib', '/usr/lib64', '/usr/local/lib', '/usr/share/icu'];

export function buildSandboxBwrapArgs(nodeExecPath = process.execPath) {
  const realNode = realpathSync(nodeExecPath);
  const args = [
    '--tmpfs', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--chdir', '/tmp',
    '--unshare-net',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent'
  ];
  for (const dir of STANDARD_LIB_DIRS) {
    if (existsSync(dir)) args.push('--ro-bind', dir, dir);
  }
  for (const link of ['/lib', '/lib64']) {
    try {
      const st = lstatSync(link);
      if (st.isSymbolicLink()) args.push('--symlink', readlinkSync(link), link);
      else if (st.isDirectory()) args.push('--ro-bind', link, link);
    } catch { /* Not present on this host. */ }
  }
  if (existsSync('/etc/ld.so.cache')) {
    args.push('--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache');
  }
  const nodeLib = resolve(dirname(realNode), '..', 'lib');
  if (existsSync(nodeLib) && !STANDARD_LIB_DIRS.includes(nodeLib) && nodeLib !== '/lib' && nodeLib !== '/lib64') {
    args.push('--ro-bind', nodeLib, nodeLib);
  }
  args.push('--ro-bind', realNode, realNode);
  return { args, nodePath: realNode };
}

const isolationProbeCache = new Map();
function verifyIsolationTools(bwrapBin = 'bwrap', prlimitBin = 'prlimit') {
  const cacheKey = `${bwrapBin}\0${prlimitBin}`;
  if (isolationProbeCache.has(cacheKey)) return isolationProbeCache.get(cacheKey);
  if (process.platform !== 'linux') {
    isolationProbeCache.set(cacheKey, false);
    return false;
  }
  const { args: bwrapArgs, nodePath } = buildSandboxBwrapArgs();
  const probe = spawnSync(
    prlimitBin,
    [
      '--data=100663296',
      '--',
      bwrapBin,
      ...bwrapArgs,
      '--',
      nodePath,
      '--jitless',
      '--v8-pool-size=1',
      '--permission',
      '--max-old-space-size=32',
      '-e',
      'const vm=require("node:vm");vm.runInContext("1+1",vm.createContext(Object.create(null)));'
    ],
    { env: { UV_THREADPOOL_SIZE: '1' }, stdio: 'ignore', timeout: 2000 }
  );
  const ok = probe.status === 0;
  isolationProbeCache.set(cacheKey, ok);
  return ok;
}

export function runVirtualTestCode(files, testPath, testCode, bail = false, {
  timeoutMs = SANDBOX_EXEC_TIMEOUT_MS,
  wallTimeoutMs = SANDBOX_WALL_TIMEOUT_MS,
  memoryMb = SANDBOX_MEMORY_MB,
  bwrapBin = 'bwrap',
  prlimitBin = 'prlimit'
} = {}) {
  if (!verifyIsolationTools(bwrapBin, prlimitBin)) {
    return {
      passed: false,
      passedCount: 0,
      total: 1,
      sandboxUnavailable: true,
      failures: ['isolated sandbox (bwrap + prlimit) is unavailable; refusing to execute untrusted code']
    };
  }
  const input = JSON.stringify({ files, testPath, testCode, bail, timeoutMs });
  // Process-wide RLIMIT_DATA (baseline Node RSS overhead + memoryMb) plus V8 heap cap.
  const dataLimitBytes = Math.max(80, memoryMb + 32) * 1024 * 1024;
  const heapMb = Math.max(16, Math.floor(memoryMb / 2));
  const { args: bwrapArgs, nodePath } = buildSandboxBwrapArgs();
  const args = [
    `--data=${dataLimitBytes}`,
    '--',
    bwrapBin,
    ...bwrapArgs,
    '--',
    nodePath,
    '--jitless',
    '--v8-pool-size=1',
    '--permission',
    `--max-old-space-size=${heapMb}`,
    '--disable-proto=throw',
    '-e',
    SANDBOX_RUNNER_SCRIPT
  ];
  const result = spawnSync(prlimitBin, args, {
    input,
    encoding: 'utf8',
    env: { UV_THREADPOOL_SIZE: '1' },
    cwd: '/tmp',
    timeout: wallTimeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: SANDBOX_MAX_OUTPUT_BYTES
  });
  if (result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGKILL' || result.signal === 'SIGTERM') {
    return { passed: false, passedCount: 0, total: 1, failures: ['sandbox execution timed out or exceeded resource limits'] };
  }
  if (result.status !== 0 || !result.stdout) {
    const detail = (result.stderr || result.error?.message || `exit ${result.status}`).trim().slice(0, 300);
    return { passed: false, passedCount: 0, total: 1, failures: [`sandbox error: ${detail}`] };
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { passed: false, passedCount: 0, total: 1, failures: ['sandbox returned malformed test output'] };
  }
}

function executeSandboxTool(call, args, workspace, task) {
  const name = call.function.name;
  if (name === 'read_file') {
    const path = normalizeVirtualPath(args.path);
    if (!Object.hasOwn(workspace, path)) return { content: `ERROR: File not found: ${path}` };
    if (args.end_line < args.start_line) return { content: 'ERROR: end_line must be >= start_line' };
    const lines = workspace[path].split('\n');
    const slice = lines.slice(args.start_line - 1, args.end_line);
    if (!slice.length) return { content: `ERROR: Line range ${args.start_line}-${args.end_line} is outside ${path} (${lines.length} lines)` };
    const numbered = slice.map((line, index) => `${args.start_line + index}: ${line}`).join('\n');
    return { content: numbered };
  }
  if (name === 'apply_edit') {
    const path = normalizeVirtualPath(args.path);
    if (!Object.hasOwn(workspace, path)) return { content: `ERROR: File not found: ${path}` };
    if (path.startsWith('tests/')) return { content: 'ERROR: Test files are read-only; edit implementation files under src/.' };
    const { old_text: oldText, new_text: newText } = args;
    const current = workspace[path];
    const first = current.indexOf(oldText);
    if (first === -1) return { content: `ERROR: old_text not found in ${path}` };
    if (current.indexOf(oldText, first + 1) !== -1) {
      return { content: `ERROR: old_text matched multiple locations in ${path}; include more surrounding context` };
    }
    // Callback replacement ensures `$&`, `$1`, and `$$` in new_text are inserted literally.
    workspace[path] = current.replace(oldText, () => newText);
    return { content: `OK: edit applied to ${path}`, edited: true };
  }
  if (name === 'run_tests') {
    const reports = [];
    let targetPassed = false;
    let allPassed = true;
    for (const rawPath of args.paths) {
      const path = normalizeVirtualPath(rawPath);
      if (!Object.hasOwn(workspace, path) || !path.startsWith('tests/')) {
        reports.push(`FAIL ${path}: test file not found`);
        allPassed = false;
        if (args.bail) break;
        continue;
      }
      const result = runVirtualTestCode(workspace, path, workspace[path], args.bail);
      if (result.sandboxUnavailable) {
        throw new ProbeError(result.failures[0] ?? 'Isolated sandbox is unavailable', 'route');
      }
      if (result.passed) {
        reports.push(`PASS ${path} (${result.passedCount}/${result.total} passed)`);
        if (path === task.testPath) targetPassed = true;
      } else {
        allPassed = false;
        reports.push(`FAIL ${path} (${result.passedCount}/${result.total} passed)\n${result.failures.map(line => `- ${line}`).join('\n')}`);
        if (args.bail) break;
      }
    }
    return { content: reports.join('\n'), testsPassed: allPassed && targetPassed };
  }
  return { content: `ERROR: Unsupported tool ${name}` };
}

async function* sseData(body) {
  const input = Readable.fromWeb(body);
  const lines = createInterface({ input, crlfDelay: Infinity });
  let data = [];
  try {
    for await (const line of lines) {
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      if (line === '' && data.length) {
        yield data.join('\n');
        data = [];
      }
    }
    if (data.length) yield data.join('\n');
  } finally {
    lines.close();
    input.destroy();
  }
}

function check(condition, detail, errorKind = 'model', options) {
  if (!condition) throw new ProbeError(detail, errorKind, options);
}

// Grunt's own failures (an exhausted pool, a skipped route) carry its error code; a provider failure
// relayed through Grunt carries the provider's. Keep both and a short body excerpt so they differ.
const BODY_EXCERPT_BYTES = 600;
const errorIdentifier = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const TRANSIENT_HTTP_STATUSES = new Set([408, 429]);

function isTransientHttpStatus(status) {
  return TRANSIENT_HTTP_STATUSES.has(status) || status >= 500 && status <= 599;
}

export function parseRetryAfterMs(headerValue, now = Date.now()) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.max(0, Math.round(Number(trimmed) * 1000));
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) return Math.max(0, parsed - now);
  return undefined;
}

async function recordHttpFailure(response, sample) {
  sample.httpStatus = response.status;
  let text = '';
  try { text = await response.text(); } catch { /* The status is still recorded. */ }
  sample.bodyExcerpt = text.slice(0, BODY_EXCERPT_BYTES);
  let error;
  try { error = JSON.parse(text)?.error; } catch { /* Not a JSON error body. */ }
  if (error && typeof error === 'object') {
    if (typeof error.code === 'string') sample.errorCode = error.code;
    if (typeof error.type === 'string') sample.errorType = error.type;
  }
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) sample.retryAfter = retryAfter;
  const poolState = response.headers.get('x-grunt-pool-state');
  if (poolState) sample.poolState = poolState;
  const transient = isTransientHttpStatus(response.status);
  throw new ProbeError(
    `HTTP ${response.status}${sample.errorCode ? ` ${sample.errorCode}` : ''}`,
    transient ? 'transient' : 'route',
    { retryable: transient }
  );
}

async function readTurn(response, startedAt, source, sample) {
  if (!response.ok) await recordHttpFailure(response, sample);
  check(!source || response.headers.get('x-grunt-source') === source, 'Grunt did not confirm the requested source', 'route');
  if (source) {
    sample.model = response.headers.get('x-grunt-model')?.trim() || null;
    check(typeof sample.model === 'string' && sample.model.length > 0, 'Grunt did not attest the served model', 'route');
    sample.adapterSha256 = response.headers.get('x-grunt-adapter-sha256');
    check(/^[0-9a-f]{64}$/.test(sample.adapterSha256 ?? ''), 'Installed adapter configuration was not attested', 'route');
  }
  check(response.body && /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? ''), 'Expected a streaming chat response', 'route');
  const message = { role: 'assistant', content: '' };
  const calls = new Map();
  let finish;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let frame;
    try { frame = JSON.parse(data); } catch { throw new ProbeError('Malformed JSON in provider stream', 'route'); }
    if (frame.error) {
      sample.httpStatus = response.status;
      const { code, type } = frame.error;
      if (typeof code === 'string' && errorIdentifier.test(code)) sample.errorCode = code;
      if (typeof type === 'string' && errorIdentifier.test(type)) sample.errorType = type;
      throw new ProbeError('Provider returned a stream error', 'transient', { retryable: true });
    }
    const choice = frame.choices?.find(entry => entry.index === 0);
    if (!choice) continue;
    const delta = choice.delta ?? {};
    finish = choice.finish_reason ?? finish;
    for (const field of ['content', 'reasoning_content', 'reasoning']) {
      if (typeof delta[field] !== 'string' || !delta[field]) continue;
      sample.ttftMs ??= performance.now() - startedAt;
      message[field] = (message[field] ?? '') + delta[field];
    }
    for (const part of delta.tool_calls ?? []) {
      check(Number.isSafeInteger(part.index) && part.index >= 0, 'Tool call has no valid stream index', 'model');
      // Some providers send `"id": null` on continuation chunks. The assembled call must still
      // carry a non-empty string ID, which parseAnswer checks.
      check(part.id == null || typeof part.id === 'string', 'Tool call ID is not a string', 'model');
      const call = calls.get(part.index) ?? { id: '', type: undefined, function: { name: '', arguments: '' } };
      call.id += part.id ?? '';
      call.type = part.type ?? call.type;
      for (const field of ['name', 'arguments']) {
        const value = part.function?.[field];
        if (typeof value !== 'string' || !value) continue;
        sample.ttftMs ??= performance.now() - startedAt;
        call.function[field] += value;
      }
      calls.set(part.index, call);
    }
  }
  sample.finishReason = finish ?? null;
  if (sample.finishReason === 'length') {
    throw new ProbeError(
      calls.size
        ? 'Response truncated at max_tokens during tool call'
        : message.content.trim()
          ? 'Response truncated at max_tokens before finishing'
          : 'Response truncated at max_tokens without content or tool call',
      'model'
    );
  }
  if (sample.finishReason !== null) {
    if (calls.size && sample.finishReason !== 'tool_calls') {
      throw new ProbeError('Expected a tool_calls finish reason', 'model');
    }
    if (!calls.size && !message.content.trim()) {
      throw new ProbeError('Expected a text reply or a function tool call', 'model');
    }
    if (calls.size && sample.ttftMs === null) {
      throw new ProbeError('Tool call has no function name or arguments', 'model');
    }
  }
  check(sample.ttftMs !== null, 'No content, reasoning, or tool delta', 'transient', { retryable: true });
  if (calls.size) message.tool_calls = [...calls.values()];
  return message;
}

// The prompts are synthetic, so tool arguments carry no secrets and a bounded excerpt is safe to keep.
// The excerpt and the failing check show whether a provider mangled the call or the model wrote it badly.
const ARGUMENT_EXCERPT_CHARS = 500;

function recordArgumentEvidence(sample, call, argumentError) {
  const excerpt = call.function.arguments.slice(0, ARGUMENT_EXCERPT_CHARS);
  sample.tool ??= call.function.name;
  sample.bodyExcerpt ??= excerpt;
  sample.argumentError ??= argumentError;
  sample.argumentErrors ??= {};
  Object.defineProperty(sample.argumentErrors, call.id, {
    value: { tool: call.function.name, bodyExcerpt: excerpt, argumentError },
    enumerable: true,
    configurable: true,
    writable: true
  });
}

function formatJsonParseDetail(error) {
  // Node's parse message can quote argument text past the excerpt cutoff, so keep only its offset.
  // Match only Node's own trailing suffix: messages that quote the text end in "is not valid JSON".
  const position = / in JSON at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(error instanceof Error ? error.message : '')?.[1];
  return position === undefined ? 'invalid JSON' : `invalid JSON at position ${position}`;
}

function isJsonObjectString(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function sanitizeAssistantHistoryMessage(message) {
  if (!message.tool_calls?.some(call => !isJsonObjectString(call.function.arguments))) {
    return message;
  }
  return {
    ...message,
    tool_calls: message.tool_calls.map(call => (isJsonObjectString(call.function.arguments)
      ? call
      : { ...call, function: { ...call.function, arguments: '{}' } }))
  };
}

function parseAnswer(message, tools, history, sample) {
  if (!message.tool_calls) {
    check(sample.finishReason === 'stop' && message.content.trim(), 'Expected a text reply or a function tool call', 'model');
    return [];
  }
  check(sample.finishReason === 'tool_calls', 'Expected a tool_calls finish reason', 'model');

  const available = tools.map(entry => entry.function.name);
  const supplied = new Set(available);
  const parsedCalls = [];
  const ids = [];
  for (const call of message.tool_calls) {
    check(call.type === 'function' && typeof call.id === 'string' && call.id.trim() && !ids.includes(call.id)
      && !history.some(turn => turn.tool_calls?.some(previous => previous.id === call.id)), 'Invalid or reused function call ID', 'model');
    ids.push(call.id);

    if (!supplied.has(call.function.name)) {
      recordArgumentEvidence(sample, call, 'unknown tool');
      parsedCalls.push({
        call,
        toolError: `ERROR: Unknown tool "${call.function.name}". Available tools: ${available.join(', ')}.`
      });
      continue;
    }

    let args;
    try {
      args = JSON.parse(call.function.arguments);
    } catch (error) {
      const detail = formatJsonParseDetail(error);
      recordArgumentEvidence(sample, call, detail);
      parsedCalls.push({
        call,
        toolError: `ERROR: Invalid JSON arguments for ${call.function.name} (${detail}). Resend valid JSON matching the tool schema.`
      });
      continue;
    }

    const validate = validators.get(call.function.name);
    if (!validate(args)) {
      const [first] = validate.errors ?? [];
      const detail = first ? `${first.instancePath || '/'} ${first.keyword}: ${first.message}` : 'schema validation failed';
      recordArgumentEvidence(sample, call, detail);
      parsedCalls.push({
        call,
        toolError: `ERROR: Invalid arguments for ${call.function.name}: ${detail}. Resend matching the tool schema.`
      });
      continue;
    }

    parsedCalls.push({ call, args });
  }
  sample.tool = message.tool_calls.map(call => call.function.name).join(',');
  return parsedCalls;
}

function resetAttemptFields(sample) {
  sample.ttftMs = null;
  sample.elapsedMs = null;
  sample.finishReason = undefined;
  sample.tool = undefined;
  sample.httpStatus = undefined;
  sample.errorCode = undefined;
  sample.errorType = undefined;
  sample.retryAfter = undefined;
  sample.poolState = undefined;
  sample.bodyExcerpt = undefined;
  sample.argumentError = undefined;
  sample.argumentErrors = undefined;
  sample.failure = undefined;
  sample.errorKind = undefined;
}

async function sendTurn({
  baseUrl, model, source, apiKey, messages, tools, toolChoice, maxTokens,
  latency, mode, fetcher, sleep, maxAttempts, baseBackoffMs, maxRetryDelayMs, maxRetryWaitMs,
  cooldownMs, hasPriorTurns, sample
}) {
  if (cooldownMs && hasPriorTurns) await sleep(cooldownMs);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    resetAttemptFields(sample);
    sample.attempts = attempt;
    const cutoff = AbortSignal.timeout(latency.cutoffMs ?? turnTimeoutMs);
    const startedAt = performance.now();
    try {
      const response = await fetcher(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal: cutoff,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...(source ? { 'X-Grunt-Qualify': '1' } : {}),
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify({
          model: source ?? model,
          messages,
          tools,
          ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
          stream: true,
          max_tokens: maxTokens
        })
      });
      const message = await readTurn(response, startedAt, source, sample);
      sample.elapsedMs = performance.now() - startedAt;
      const measuredMs = mode === 'grunt' ? sample.elapsedMs : sample.ttftMs;
      if (!(measuredMs < latency.limitMs)) {
        throw new ProbeError(latency.failure, 'route');
      }
      return message;
    } catch (error) {
      const timedOut = cutoff.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const probeError = error instanceof ProbeError
        ? error
        : new ProbeError(
          timedOut ? 'Turn timed out' : (error instanceof Error ? error.message : String(error)),
          'transient',
          { retryable: true }
        );
      sample.failure = probeError.message;
      sample.errorKind = probeError.errorKind;
      if (probeError.retryable && attempt < maxAttempts) {
        const retryAfterMs = parseRetryAfterMs(sample.retryAfter);
        const retryWaitMs = retryAfterMs !== undefined
          ? retryAfterMs
          : Math.min(baseBackoffMs * (2 ** (attempt - 1)), maxRetryDelayMs);
        const waitMs = Math.max(retryWaitMs, cooldownMs);
        // Never overflow Node's 32-bit timer or sleep across long rate-limit windows;
        // exit inconclusive immediately instead of sending an early retry.
        if (waitMs > maxRetryWaitMs || waitMs > MAX_NODE_TIMEOUT_MS) {
          sample.failure = `${probeError.message} (retry wait ${Math.ceil(waitMs / 1000)}s exceeds ${Math.floor(maxRetryWaitMs / 1000)}s limit)`;
          throw new ProbeError(sample.failure, 'transient');
        }
        if (waitMs > 0) await sleep(waitMs);
        continue;
      }
      throw probeError;
    }
  }
}

export async function qualifyToolRoute({
  baseUrl,
  model,
  source,
  apiKey,
  nativeCheck = false,
  cooldownMs = 0,
  latencyLimitMs,
  maxTokens = DEFAULT_MAX_TOKENS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
  maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
  maxRetryWaitMs = DEFAULT_MAX_RETRY_WAIT_MS,
  fetcher = fetch,
  sleep = delay
}) {
  check(Number.isSafeInteger(cooldownMs) && cooldownMs >= 0 && cooldownMs <= 2 ** 31 - 1, 'Invalid delay between provider requests', 'route');
  check(Number.isSafeInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 10, 'Invalid retry attempt limit', 'route');
  check(Number.isSafeInteger(maxTokens) && maxTokens >= 256, 'Invalid max_tokens value', 'route');
  const mode = source ? 'grunt' : 'api';
  const effectiveLatencyLimitMs = latencyLimitMs ?? DEFAULT_LATENCY_LIMIT_MS[mode];
  check(Number.isSafeInteger(effectiveLatencyLimitMs) && effectiveLatencyLimitMs >= 1000 && effectiveLatencyLimitMs <= 300_000, 'Invalid latency limit', 'route');
  const durationLabel = effectiveLatencyLimitMs % 1000 === 0 ? `${effectiveLatencyLimitMs / 1000} seconds` : `${effectiveLatencyLimitMs} ms`;
  const latency = {
    metric: mode === 'grunt' ? 'whole-reply' : 'first-token',
    limitMs: effectiveLatencyLimitMs,
    failure: `${mode === 'grunt' ? 'Whole reply' : 'First token'} took ${durationLabel} or more`,
    cutoffMs: Math.max(turnTimeoutMs, effectiveLatencyLimitMs + 10_000)
  };
  const report = {
    suite: COMPETENCY_SUITE,
    target: source ?? model,
    mode,
    latencyMetric: latency.metric,
    latencyLimitMs: latency.limitMs,
    maxTokens,
    verdict: 'fail',
    qualified: false,
    scenarios: [],
    turns: []
  };
  if (cooldownMs) report.cooldownMs = cooldownMs;

  const assertConsistentAttestation = sample => {
    if (!source) return;
    if (report.attestedModel === undefined) {
      report.attestedModel = sample.model;
      report.attestedAdapterSha256 = sample.adapterSha256;
      return;
    }
    check(sample.model === report.attestedModel, `Attested model changed mid-qualification (${report.attestedModel} -> ${sample.model})`, 'route');
    check(sample.adapterSha256 === report.attestedAdapterSha256, 'Attested adapter configuration changed mid-qualification', 'route');
  };

  const requestTurn = async (messages, tools, sample, hasPriorTurns) => {
    const message = await sendTurn({
      baseUrl, model, source, apiKey, messages, tools, toolChoice: 'auto',
      maxTokens, latency, mode, fetcher, sleep, maxAttempts: nativeCheck ? 1 : maxAttempts,
      baseBackoffMs, maxRetryDelayMs, maxRetryWaitMs, cooldownMs, hasPriorTurns, sample
    });
    assertConsistentAttestation(sample);
    return message;
  };

  if (nativeCheck) {
    check(source && source !== 'grunt' && !model && /^[a-z0-9][a-z0-9_-]*$/.test(source), 'Native check requires an explicit Grunt source ID', 'route');
    report.suite = 'native-round-trip-v1';
    // Keep diagnostic evidence separate from admission. Never print raw HTTP
    // errors, tool arguments, provider text or exception messages in this mode.
    const order = randomBytes(6).toString('hex');
    const messages = [{ role: 'user', content: `What is the tracking number for order ${order}?` }];
    const tools = [tool('lookup_order', 'Look up an order and its tracking number.', object({ order_id: string }))];
    const sample = {};
    let stage = 'call';
    try {
      const answer = await requestTurn(messages, tools, sample, false);
      const call = answer.tool_calls?.[0];
      check(sample.finishReason === 'tool_calls' && answer.tool_calls?.length === 1 && call.type === 'function'
        && call.id.trim() && call.function.name === 'lookup_order', 'Invalid call');
      let args;
      try { args = JSON.parse(call.function.arguments); } catch { throw new ProbeError('Invalid arguments', 'model'); }
      check(args?.order_id === order && Object.keys(args).length === 1, 'Wrong order');
      report.turns.push({ stage, elapsedMs: sample.elapsedMs, passed: true });

      stage = 'result';
      const tracking = randomBytes(8).toString('hex');
      messages.push(answer, { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ tracking_number: tracking }) });
      const result = await requestTurn(messages, tools, sample, true);
      check(sample.finishReason === 'stop' && !result.tool_calls && result.content.includes(tracking), 'Missing tracking number');
      report.turns.push({ stage, elapsedMs: sample.elapsedMs, passed: true });
      report.verdict = 'pass';
    } catch (error) {
      const errorKind = error instanceof ProbeError ? error.errorKind : 'route';
      report.turns.push({ stage, elapsedMs: sample.elapsedMs, passed: false, errorKind, httpStatus: sample.httpStatus });
      if (errorKind === 'transient') report.verdict = 'inconclusive';
    }
    return report;
  }

  // L1-L3: real in-memory read_file / apply_edit / run_tests coding competency tasks.
  for (const task of createCodingTasks()) {
    const workspace = { ...task.files };
    const messages = [{ role: 'user', content: task.prompt }];
    const summary = { name: task.name, verdict: 'fail', turns: 0 };
    report.scenarios.push(summary);
    let editedAny = false;
    let testsGreenSinceEdit = false;
    let completedCleanly = false;

    for (let turn = 1; turn <= task.maxTurns; turn += 1) {
      const sample = {
        scenario: task.name,
        turn,
        toolChoice: 'auto',
        ttftMs: null,
        elapsedMs: null,
        passed: false
      };
      const hadPrior = report.turns.length > 0;
      report.turns.push(sample);
      summary.turns += 1;
      try {
        const message = await requestTurn(messages, repairTools, sample, hadPrior);
        const parsedCalls = parseAnswer(message, repairTools, messages, sample);
        if (!parsedCalls.length) {
          check(editedAny, 'Stopped without editing any implementation file', 'model');
          check(testsGreenSinceEdit, 'Stopped without verifying passing tests after the latest edit', 'model');
          const visible = runVirtualTestCode(workspace, task.testPath, workspace[task.testPath], false);
          if (visible.sandboxUnavailable) throw new ProbeError(visible.failures[0] ?? 'Isolated sandbox is unavailable', 'route');
          check(visible.passed, `Visible tests failed: ${visible.failures.join('; ')}`, 'model');
          const hidden = runVirtualTestCode(workspace, `${task.testPath}.hidden`, task.hiddenTests, false);
          if (hidden.sandboxUnavailable) throw new ProbeError(hidden.failures[0] ?? 'Isolated sandbox is unavailable', 'route');
          check(hidden.passed, `Hidden specification checks failed: ${hidden.failures.join('; ')}`, 'model');
          sample.passed = true;
          completedCleanly = true;
          summary.verdict = 'pass';
          break;
        }
        if (testsGreenSinceEdit) {
          throw new ProbeError('Model continued calling tools after tests already passed', 'model');
        }
        messages.push(sanitizeAssistantHistoryMessage(message));
        for (const { call, args, toolError } of parsedCalls) {
          if (toolError) {
            messages.push({ role: 'tool', tool_call_id: call.id, content: toolError });
            continue;
          }
          const outcome = executeSandboxTool(call, args, workspace, task);
          if (outcome.edited) {
            editedAny = true;
            testsGreenSinceEdit = false;
          }
          if (outcome.testsPassed) {
            testsGreenSinceEdit = true;
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: outcome.content });
        }
        sample.passed = true;
      } catch (error) {
        const errorKind = error instanceof ProbeError ? error.errorKind : 'transient';
        sample.failure = error instanceof Error ? error.message : String(error);
        sample.errorKind = errorKind;
        summary.verdict = errorKind === 'transient' ? 'inconclusive' : 'fail';
        summary.failure = sample.failure;
        summary.errorKind = errorKind;
        report.verdict = summary.verdict;
        report.qualified = false;
        return report;
      }
    }

    if (!completedCleanly) {
      const lastTurn = report.turns.at(-1);
      if (lastTurn) {
        lastTurn.passed = false;
        lastTurn.failure = 'Exceeded turn budget without completing task';
        lastTurn.errorKind = 'model';
      }
      summary.verdict = 'fail';
      summary.failure = 'Exceeded turn budget without completing task';
      summary.errorKind = 'model';
      report.verdict = 'fail';
      report.qualified = false;
      return report;
    }
  }

  report.verdict = 'pass';
  report.qualified = true;
  return report;
}

export function verdictExitCode(verdict) {
  if (verdict === 'pass') return 0;
  if (verdict === 'inconclusive') return 2;
  return 1;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'base-url': { type: 'string' },
      model: { type: 'string' },
      source: { type: 'string' },
      'native-check': { type: 'boolean' },
      'cooldown-seconds': { type: 'string' },
      'latency-limit-seconds': { type: 'string' },
      help: { type: 'boolean' }
    }
  });
  if (values.help) {
    console.log('Usage: node scripts/qualify-tool-route.mjs --base-url <URL ending in /v1> (--model <upstream-model-id> | --source <grunt-source-id> [--native-check]) [--cooldown-seconds <seconds>] [--latency-limit-seconds <seconds>]\n--native-check tests one native tool round trip without retries or coding qualification.\nSet QUALIFY_TOOL_API_KEY for endpoints that require bearer authentication.\nExit codes: 0 = pass, 1 = fail, 2 = inconclusive (transient upstream error).');
    return;
  }
  const defaultPort = /^\d+$/.test(process.env.GRUNT_PORT ?? '') && Number(process.env.GRUNT_PORT) >= 1 && Number(process.env.GRUNT_PORT) <= 65535
    ? process.env.GRUNT_PORT
    : '8788';
  const url = new URL(values['base-url'] ?? (values.source ? `http://127.0.0.1:${defaultPort}/v1` : ''));
  check(Boolean(values.model) !== Boolean(values.source) && values.source !== 'grunt', 'Choose either an upstream model or an explicit Grunt source ID', 'route');
  check(!url.username && !url.password && !url.search && !url.hash, 'Supply a base URL without credentials, query parameters, or a fragment', 'route');
  check(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Use HTTPS or loopback HTTP', 'route');
  const cooldownMs = Number(values['cooldown-seconds'] ?? 0) * 1000;
  const latencyLimitMs = values['latency-limit-seconds'] !== undefined ? Number(values['latency-limit-seconds']) * 1000 : undefined;
  const report = await qualifyToolRoute({
    baseUrl: url.href,
    model: values.model,
    source: values.source,
    nativeCheck: values['native-check'],
    apiKey: process.env.QUALIFY_TOOL_API_KEY,
    cooldownMs,
    ...(latencyLimitMs !== undefined ? { latencyLimitMs } : {})
  });
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = verdictExitCode(report.verdict);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
