import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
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
  const textReply = 'READY';
  const choicePrompt = 'Reply with exactly READY if you can answer in text. If the API requires a function call, use its selected function (or either if unnamed) to read lines 1 through 2 of src/status.ts.';
  const args = { path: 'src/status.ts', start_line: 1, end_line: 2 };
  // Each control starts with identical messages and tools. Only tool_choice changes.
  const controls = [
    { choice: 'auto', exactText: textReply },
    { choice: 'required', names: choiceTools.map(entry => entry.function.name), args },
    { choice: named('read_file'), name: 'read_file', args },
    { choice: named('read_snapshot'), name: 'read_snapshot', args }
  ];
  // These results belong to a synthetic repo. The probe never executes a returned tool call.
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
  const names = step.names ?? [step.name];
  check(names.includes(call.function.name), `Expected ${names.join(' or ')}, got a different tool`);
  sample.tool = call.function.name;
  let args;
  try { args = JSON.parse(call.function.arguments); } catch { throw new Error('Tool arguments are not valid JSON'); }
  check(validators.get(sample.tool)(args), 'Tool arguments do not match the JSON schema');
  check(isDeepStrictEqual(args, step.args), 'Tool arguments do not match the task or the prior tool result');
  check(sample.finishReason === 'tool_calls', 'Expected a tool_calls finish reason');
  return call.id;
}

export function passedInstalledQualification(report, source, model, adapterSha256) {
  if (!/^[0-9a-f]{64}$/.test(adapterSha256 ?? '') || report?.mode !== 'grunt' || report.target !== source || report.qualified !== true || !Array.isArray(report.turns)) return false;
  const expected = scenarios().flatMap(scenario => scenario.steps.map((step, i) => ({
    scenario: scenario.name, turn: i + 1, toolChoice: typeof step.choice === 'string' ? step.choice : step.name
  })));
  return report.turns.length === expected.length && expected.every((step, i) => {
    const observed = report.turns[i];
    return observed?.passed === true && observed.model === model && observed.adapterSha256 === adapterSha256 && observed.scenario === step.scenario
      && observed.turn === step.turn && observed.toolChoice === step.toolChoice
      && Number.isFinite(observed.ttftMs) && observed.ttftMs >= 0 && observed.ttftMs < firstTokenLimitMs;
  });
}

export async function readAdmissions(directory) {
  const files = await readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const receipts = [];
  for (const name of files.filter(file => /^\d{4}-\d{2}-\d{2}\.json$/.test(file)).sort()) {
    const report = JSON.parse(await readFile(join(directory, name), 'utf8'));
    receipts.push(...(report.admissions ?? []));
  }
  return receipts;
}

const publicModels = {
  opencode: 'https://opencode.ai/zen/v1/models', kilo: 'https://ai-gateway.kilo.ai/api/v1/models',
  'mistral-vibe': 'https://api.mistral.ai/v1/models', livekit: 'https://agent-gateway.livekit.cloud/v1/models',
  pollinations: 'https://gen.pollinations.ai/v1/models', beatapi: 'https://api.beatapi.io/v1/models',
  hermes: 'https://inference-api.nousresearch.com/v1/models',
  nous: 'https://inference-api.nousresearch.com/v1/models', numes: 'https://api.numes.ai/api/v1/models',
  inferbase: 'https://api.inferbase.ai/v1/models', tokenrouter: 'https://api.tokenrouter.com/v1/models',
  kyrune: 'https://kyrune.com/api/v1/models', axforge: 'https://api.axforge.ai/v1/models',
  zro: 'https://zro.moonmath.ai/v1/models', tokenharbor: 'https://tokenharbor.ai/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
  zai: 'https://api.z.ai/api/paas/v4/models'
};

export function hasCompleteCatalog(catalogProbe) {
  if (!catalogProbe || typeof catalogProbe !== 'object' || catalogProbe.status !== 'ok') return false;
  if (
    catalogProbe.incomplete === true
    || catalogProbe.complete === false
    || catalogProbe.has_more
    || catalogProbe.next
    || catalogProbe.nextPageToken
    || catalogProbe.next_page_token
  ) {
    return false;
  }
  return Array.isArray(catalogProbe.models)
    && catalogProbe.models.every(id => typeof id === 'string' && id.length > 0);
}

export function endpoint(registry, adapter) {
  const id = typeof adapter === 'string' ? adapter : adapter.id;
  const api = (typeof adapter === 'object' && adapter ? adapter.declarative : undefined)
    ?? registry.openAiMigrations?.[id]
    ?? registry.declarativeMigrations?.[id];
  const path = api?.modelsEndpoint ?? api?.compatibleApi?.catalogAvailabilityPath;
  if (api?.baseUrl && path && !path.includes('{')) return new URL(path, api.baseUrl).href;
  return publicModels[id];
}

export function hasAdmission(adapter, receipts, fingerprint) {
  const models = adapter.models ?? (adapter.model ? [adapter.model] : []);
  const config = fingerprint(adapter);
  return models.length > 0 && receipts.some(receipt =>
    receipt?.adapter?.id === adapter.id && fingerprint(receipt.adapter) === config
    && receipt.signupOk === true && !receipt.blockedGate && Boolean(adapter.signup && adapter.hints || ['opencode', 'kilo'].includes(adapter.id))
    && receipt.catalog?.adapterSha256 === config && receipt.catalog.complete === true
    && hasCompleteCatalog(receipt.catalog) && typeof receipt.catalog.endpoint === 'string' && receipt.catalog.endpoint === endpoint({}, adapter)
    && Array.isArray(receipt.catalog.models) && Array.isArray(receipt.qualifications)
    && models.every(model => receipt.catalog.models.includes(model)
      && receipt.qualifications.some(report => passedInstalledQualification(report, adapter.id, model, config))));
}

export async function qualifyToolRoute({ baseUrl, model, source, apiKey, fetcher = fetch }) {
  const report = { target: source ?? model, mode: source ? 'grunt' : 'api', firstTokenLimitMs, qualified: false, turns: [] };
  const probes = scenarios();
  for (const scenario of probes) {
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
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...(source ? { 'X-Grunt-Qualify': '1' } : {}), ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model: source ?? model, messages, tools: scenario.tools, tool_choice: step.choice, stream: true, max_tokens: 1536 })
        });
        const message = await readTurn(response, startedAt, source, sample);
        if (step.name || step.names) {
          const id = assertToolCall(message, step, messages, sample);
          if (step.result !== undefined) messages.push(message, { role: 'tool', tool_call_id: id, content: step.result });
        } else if (step.exactText !== undefined) {
          check(sample.finishReason === 'stop' && !message.tool_calls && message.content.trim() === step.exactText,
            'Expected the text-only control reply');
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
  report.qualified = report.turns.length === probes.reduce((count, probe) => count + probe.steps.length, 0)
    && report.turns.every(turn => turn.passed);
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
