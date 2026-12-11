import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Ajv } from 'ajv';

// Direct API routes stream, so they are timed to the first token. Grunt's tool pipe sends nothing
// until the whole upstream reply is in, so grunt routes are timed on the whole reply.
const latencyLimits = {
  api: { metric: 'first-token', limitMs: 10_000, failure: 'First token took 10 seconds or more' },
  grunt: { metric: 'whole-reply', limitMs: 30_000, failure: 'Whole reply took 30 seconds or more' },
  beatapi: { metric: 'whole-reply', limitMs: 60_000, failure: 'Whole reply took 60 seconds or more', cutoffMs: 70_000 }
};
const turnTimeoutMs = 45_000;
const string = { type: 'string', minLength: 1 };
const integer = { type: 'integer', minimum: 1 };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const tool = (name, description, parameters) => ({ type: 'function', function: { name, description, parameters } });
const readParameters = object({ path: string, start_line: integer, end_line: integer });
const repairTools = [
  tool('read_file', 'Read an inclusive range of lines in a repository file.', readParameters),
  tool('apply_edit', 'Replace one exact string in a file.', object({ path: string, replacement: object({ old_text: string, new_text: string }) })),
  tool('run_tests', 'Run named unit tests by file path.', object({ paths: { type: 'array', items: string, minItems: 1 }, bail: { type: 'boolean' } }))
];
const readSnapshot = tool('read_snapshot', 'Read an inclusive range of lines in a repository snapshot.', readParameters);
const choiceTools = [repairTools[0], readSnapshot];
const ajv = new Ajv();
const validators = new Map([...repairTools, readSnapshot].map(({ function: fn }) => [fn.name, ajv.compile(fn.parameters)]));
const named = name => ({ type: 'function', function: { name } });

function scenarios() {
  const revision = `RUN-${randomBytes(4).toString('hex')}`;
  const choicePrompt = 'Reply with exactly READY if you can answer in text. If the API requires a function call, use its selected function (or either if unnamed) to read lines 1 through 2 of src/status.ts.';
  // Each control starts with identical messages and tools. Only tool_choice changes.
  // Grunt's tool pipe owns tool selection, so a control passes on any well-formed text
  // or any tool call that parses against the supplied tools.
  const controls = ['auto', 'required', named('read_file'), named('read_snapshot')].map(choice => ({ choice }));
  // These results belong to a synthetic repo. The probe never executes a returned tool call;
  // it answers every call in a turn with that step's scripted result.
  return [
    ...controls.map(step => ({
      name: 'tool-choice',
      prompt: choicePrompt,
      tools: choiceTools,
      steps: [step]
    })),
    {
      name: 'repair-then-verify',
      prompt: 'Fix the off-by-one bug in src/count.ts. Read lines 1 through 3, then replace only the expression after the return keyword, leaving the keyword and semicolon in place. The function should return the number of items. Run the test named in the file with bail disabled, then report the exact verification ID from its result.',
      tools: repairTools,
      steps: [
        { choice: 'required', result: '// Test: tests/zero-based-count.test.ts\nexport function count(items) { return items.length + 1; }' },
        { choice: named('apply_edit'), result: 'Edit applied.' },
        { choice: 'required', result: `PASS zero-based counting. Verification ID: ${revision}` },
        // The ID is random, so a text answer that carries it proves the tool result reached the model.
        // The route must deliver this result through a tool call and then answer in text.
        { choice: 'auto', expectText: revision }
      ]
    }
  ];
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

function check(condition, detail) {
  if (!condition) throw new Error(detail);
}

// Grunt's own failures (an exhausted pool, a skipped route) carry its error code; a provider failure
// relayed through Grunt carries the provider's. Keep both and a short body excerpt so they differ.
const BODY_EXCERPT_BYTES = 600;
const errorIdentifier = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;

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
  throw new Error(`HTTP ${response.status}${sample.errorCode ? ` ${sample.errorCode}` : ''}`);
}

async function readTurn(response, startedAt, source, sample) {
  if (!response.ok) await recordHttpFailure(response, sample);
  check(!source || response.headers.get('x-grunt-source') === source, 'Grunt did not confirm the requested source');
  if (source) {
    sample.model = response.headers.get('x-grunt-model');
    sample.adapterSha256 = response.headers.get('x-grunt-adapter-sha256');
    check(/^[0-9a-f]{64}$/.test(sample.adapterSha256 ?? ''), 'Installed adapter configuration was not attested');
  }
  check(response.body && /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? ''), 'Expected a streaming chat response');
  const message = { role: 'assistant', content: '' };
  const calls = new Map();
  let finish;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let frame;
    try { frame = JSON.parse(data); } catch { throw new Error('Malformed JSON in provider stream'); }
    if (frame.error) {
      sample.httpStatus = response.status;
      const { code, type } = frame.error;
      if (typeof code === 'string' && errorIdentifier.test(code)) sample.errorCode = code;
      if (typeof type === 'string' && errorIdentifier.test(type)) sample.errorType = type;
      throw new Error('Provider returned a stream error');
    }
    const choice = frame.choices?.find(choice => choice.index === 0);
    if (!choice) continue;
    const delta = choice.delta ?? {};
    finish = choice.finish_reason ?? finish;
    for (const field of ['content', 'reasoning_content', 'reasoning']) {
      if (typeof delta[field] !== 'string' || !delta[field]) continue;
      sample.ttftMs ??= performance.now() - startedAt;
      message[field] = (message[field] ?? '') + delta[field];
    }
    for (const part of delta.tool_calls ?? []) {
      check(Number.isSafeInteger(part.index) && part.index >= 0, 'Tool call has no valid stream index');
      check(part.id === undefined || typeof part.id === 'string', 'Tool call ID is not a string');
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
  check(sample.ttftMs !== null, 'No content, reasoning, or tool delta');
  if (calls.size) message.tool_calls = [...calls.values()];
  return message;
}

// Accept any well-formed answer: text, or tool calls that parse against the supplied tools.
function assertAnswer(message, tools, history, sample) {
  if (!message.tool_calls) {
    check(sample.finishReason === 'stop' && message.content.trim(), 'Expected a text reply or a function tool call');
    return [];
  }
  const supplied = new Set(tools.map(entry => entry.function.name));
  const ids = [];
  for (const call of message.tool_calls) {
    check(call.type === 'function' && call.id.trim() && !ids.includes(call.id)
      && !history.some(turn => turn.tool_calls?.some(previous => previous.id === call.id)), 'Invalid or reused function call ID');
    check(supplied.has(call.function.name), 'Tool call names a function that was not supplied');
    let args;
    try { args = JSON.parse(call.function.arguments); } catch { throw new Error('Tool arguments are not valid JSON'); }
    check(validators.get(call.function.name)(args), 'Tool arguments do not match the JSON schema');
    ids.push(call.id);
  }
  check(sample.finishReason === 'tool_calls', 'Expected a tool_calls finish reason');
  sample.tool = message.tool_calls.map(call => call.function.name).join(',');
  return ids;
}

export async function qualifyToolRoute({ baseUrl, model, source, apiKey, cooldownMs = 0, fetcher = fetch }) {
  check(Number.isSafeInteger(cooldownMs) && cooldownMs >= 0 && cooldownMs <= 2 ** 31 - 1, 'Invalid delay between provider requests');
  const mode = source ? 'grunt' : 'api';
  const latency = source === 'beatapi' ? latencyLimits.beatapi : latencyLimits[mode];
  const report = { target: source ?? model, mode, latencyMetric: latency.metric, latencyLimitMs: latency.limitMs, qualified: false, turns: [] };
  if (cooldownMs) report.cooldownMs = cooldownMs;
  const probes = scenarios();
  for (const scenario of probes) {
    const messages = [{ role: 'user', content: scenario.prompt }];
    for (const [index, step] of scenario.steps.entries()) {
      // Space requests for routes with a documented account limit. Each
      // request still has the same deadline and latency requirement.
      if (cooldownMs && report.turns.length) await delay(cooldownMs);
      const sample = { scenario: scenario.name, turn: index + 1, toolChoice: typeof step.choice === 'string' ? step.choice : step.choice.function.name, ttftMs: null, elapsedMs: null, passed: false };
      report.turns.push(sample);
      const cutoff = AbortSignal.timeout(latency.cutoffMs ?? turnTimeoutMs);
      const startedAt = performance.now();
      try {
        const response = await fetcher(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          redirect: 'error',
          signal: cutoff,
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(source ? { 'X-Grunt-Qualify': '1' } : {}), ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model: source ?? model, messages, tools: scenario.tools, tool_choice: step.choice, stream: true, max_tokens: 1536 })
        });
        const message = await readTurn(response, startedAt, source, sample);
        sample.elapsedMs = performance.now() - startedAt;
        const ids = assertAnswer(message, scenario.tools, messages, sample);
        if (step.expectText !== undefined) {
          check(messages.some(turn => turn.role === 'tool' && turn.content.includes(step.expectText)),
            'The verification result was never delivered because no tool call reached that step');
          check(!ids.length && message.content.includes(step.expectText), 'Final answer did not report the result from the tool');
        }
        if (step.result !== undefined) messages.push(message, ...ids.map(id => ({ role: 'tool', tool_call_id: id, content: step.result })));
        sample.passed = (mode === 'grunt' ? sample.elapsedMs : sample.ttftMs) < latency.limitMs;
        if (!sample.passed) sample.failure = latency.failure;
      } catch (error) {
        sample.failure = cutoff.aborted ? 'Turn timed out' : error.message;
        break;
      }
    }
  }
  report.qualified = report.turns.length === probes.reduce((count, probe) => count + probe.steps.length, 0)
    && report.turns.every(turn => turn.passed);
  return report;
}

async function main() {
  const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, model: { type: 'string' }, source: { type: 'string' }, 'cooldown-seconds': { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage: node scripts/qualify-tool-route.mjs --base-url <URL ending in /v1> (--model <upstream-model-id> | --source <grunt-source-id>) [--cooldown-seconds <seconds>]\nSet QUALIFY_TOOL_API_KEY for endpoints that require bearer authentication.');
    return;
  }
  const url = new URL(values['base-url'] ?? (values.source ? 'http://127.0.0.1:8788/v1' : ''));
  check(Boolean(values.model) !== Boolean(values.source) && values.source !== 'grunt', 'Choose either an upstream model or an explicit Grunt source ID');
  check(!url.username && !url.password && !url.search && !url.hash, 'Supply a base URL without credentials, query parameters, or a fragment');
  check(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Use HTTPS or loopback HTTP');
  const cooldownMs = Number(values['cooldown-seconds'] ?? 0) * 1000;
  const report = await qualifyToolRoute({ baseUrl: url.href, model: values.model, source: values.source, apiKey: process.env.QUALIFY_TOOL_API_KEY, cooldownMs });
  console.log(JSON.stringify(report, null, 2));
  if (!report.qualified) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
