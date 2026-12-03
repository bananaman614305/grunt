import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { Ajv } from 'ajv';

const firstTokenLimitMs = 10_000;
const turnTimeoutMs = 45_000;
const string = { type: 'string', minLength: 1 };
const integer = { type: 'integer', minimum: 1 };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const tool = (name, description, parameters) => ({ type: 'function', function: { name, description, parameters } });
const tools = [
  tool('read_file', 'Read an inclusive range of lines in a repository file.', object({ path: string, start_line: integer, end_line: integer })),
  tool('apply_edit', 'Replace one exact string in a file.', object({ path: string, replacement: object({ old_text: string, new_text: string }) })),
  tool('run_tests', 'Run named unit tests by file path.', object({ paths: { type: 'array', items: string, minItems: 1 }, bail: { type: 'boolean' } }))
];
const ajv = new Ajv();
const validators = new Map(tools.map(({ function: fn }) => [fn.name, ajv.compile(fn.parameters)]));
const named = name => ({ type: 'function', function: { name } });

function scenarios() {
  const ticket = `QA-${randomBytes(4).toString('hex')}`;
  const revision = `RUN-${randomBytes(4).toString('hex')}`;
  // These results belong to a synthetic repo. The probe never executes a returned tool call.
  return [
    {
      name: 'inspect-then-test',
      prompt: 'Investigate the parser regression. Read only lines 4 through 8 of src/parser.ts. The file names the test to run next. Run it with bail enabled, then report the exact failure ticket from the test result.',
      steps: [
        { choice: 'required', name: 'read_file', args: { path: 'src/parser.ts', start_line: 4, end_line: 8 }, result: '// Regression coverage: tests/parse-empty-input.test.ts\nexport const parse = s => s.split(",");' },
        { choice: named('run_tests'), name: 'run_tests', args: { paths: ['tests/parse-empty-input.test.ts'], bail: true }, result: `FAIL empty input: expected [], received [""]. Failure ticket: ${ticket}` },
        { choice: 'auto', expectText: ticket }
      ]
    },
    {
      name: 'repair-then-verify',
      prompt: 'Fix the off-by-one bug in src/count.ts. Read lines 1 through 3, then replace exactly the return expression to use zero-based counting. The file names its test. After editing, run that one test with bail disabled and report the exact verification ID from its result.',
      steps: [
        { choice: 'required', name: 'read_file', args: { path: 'src/count.ts', start_line: 1, end_line: 3 }, result: '// Test: tests/zero-based-count.test.ts\nexport function count(items) { return items.length + 1; }' },
        { choice: named('apply_edit'), name: 'apply_edit', args: { path: 'src/count.ts', replacement: { old_text: 'items.length + 1', new_text: 'items.length' } }, result: 'Edit applied.' },
        { choice: 'required', name: 'run_tests', args: { paths: ['tests/zero-based-count.test.ts'], bail: false }, result: `PASS zero-based counting. Verification ID: ${revision}` },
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

async function readTurn(response, startedAt, source, sample) {
  check(response.ok, `HTTP ${response.status}`);
  check(!source || response.headers.get('x-grunt-source') === source, 'Grunt did not confirm the requested source');
  check(response.body && /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? ''), 'Expected a streaming chat response');
  const message = { role: 'assistant', content: '' };
  const calls = new Map();
  let finish;
  for await (const data of sseData(response.body)) {
    if (data === '[DONE]') break;
    let frame;
    try { frame = JSON.parse(data); } catch { throw new Error('Malformed JSON in provider stream'); }
    check(!frame.error, 'Provider returned a stream error');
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

function assertToolCall(message, step, history, sample) {
  check(message.tool_calls?.length === 1, 'Expected exactly one function tool call');
  const [call] = message.tool_calls;
  check(call.type === 'function' && call.id.trim() && !history.some(turn => turn.tool_calls?.some(previous => previous.id === call.id)), 'Invalid or reused function call ID');
  check(call.function.name === step.name, `Expected ${step.name}, got a different tool`);
  sample.tool = step.name;
  let args;
  try { args = JSON.parse(call.function.arguments); } catch { throw new Error('Tool arguments are not valid JSON'); }
  check(validators.get(step.name)(args), 'Tool arguments do not match the JSON schema');
  check(isDeepStrictEqual(args, step.args), 'Tool arguments do not match the task or the prior tool result');
  check(sample.finishReason === 'tool_calls', 'Expected a tool_calls finish reason');
  return call.id;
}

export async function qualifyToolRoute({ baseUrl, model, source, apiKey, fetcher = fetch }) {
  const report = { target: source ?? model, mode: source ? 'grunt' : 'api', firstTokenLimitMs, qualified: false, turns: [] };
  for (const scenario of scenarios()) {
    const messages = [{ role: 'user', content: scenario.prompt }];
    for (const [index, step] of scenario.steps.entries()) {
      const sample = { scenario: scenario.name, turn: index + 1, toolChoice: typeof step.choice === 'string' ? step.choice : step.name, ttftMs: null, passed: false };
      report.turns.push(sample);
      const cutoff = AbortSignal.timeout(turnTimeoutMs);
      const startedAt = performance.now();
      try {
        const response = await fetcher(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          redirect: 'error',
          signal: cutoff,
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model: source ?? model, messages, tools, tool_choice: step.choice, stream: true, max_tokens: 768 })
        });
        const message = await readTurn(response, startedAt, source, sample);
        if (step.name) {
          const id = assertToolCall(message, step, messages, sample);
          messages.push(message, { role: 'tool', tool_call_id: id, content: step.result });
        } else {
          check(sample.finishReason === 'stop' && !message.tool_calls && message.content.includes(step.expectText), 'Final answer did not report the result from the tool');
        }
        sample.passed = sample.ttftMs < firstTokenLimitMs;
        if (!sample.passed) sample.failure = 'First token took 10 seconds or more';
      } catch (error) {
        sample.failure = cutoff.aborted ? 'Turn timed out' : error.message;
        break;
      }
    }
  }
  report.qualified = report.turns.length === 7 && report.turns.every(turn => turn.passed);
  return report;
}

async function main() {
  const { values } = parseArgs({ options: { 'base-url': { type: 'string' }, model: { type: 'string' }, source: { type: 'string' }, help: { type: 'boolean' } } });
  if (values.help) {
    console.log('Usage: node scripts/qualify-tool-route.mjs --base-url <URL ending in /v1> (--model <upstream-model-id> | --source <grunt-source-id>)\nSet QUALIFY_TOOL_API_KEY for endpoints that require bearer authentication.');
    return;
  }
  const url = new URL(values['base-url'] ?? (values.source ? 'http://127.0.0.1:8788/v1' : ''));
  check(Boolean(values.model) !== Boolean(values.source) && values.source !== 'grunt', 'Choose either an upstream model or an explicit Grunt source ID');
  check(!url.username && !url.password && !url.search && !url.hash, 'Supply a base URL without credentials, query parameters, or a fragment');
  check(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'Use HTTPS or loopback HTTP');
  const report = await qualifyToolRoute({ baseUrl: url.href, model: values.model, source: values.source, apiKey: process.env.QUALIFY_TOOL_API_KEY });
  console.log(JSON.stringify(report, null, 2));
  if (!report.qualified) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
