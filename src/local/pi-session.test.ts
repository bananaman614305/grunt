import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { onPath } from './harnesses.js';
import { configurePi } from './pi-setup.js';

const hasPi = await onPath('pi');
const run = promisify(execFile);
const uuidV4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function stream(delta: object, finishReason: string | null, outputTokens = 1) {
  const chunk = { id: 'fixture', object: 'chat.completion.chunk' };
  const frames = [{ ...chunk, choices: [{ index: 0, delta, finish_reason: finishReason }] }];
  const usage = { ...chunk, choices: [], usage: { prompt_tokens: 5, completion_tokens: outputTokens, total_tokens: outputTokens + 5 } };
  const body = [...frames, ...(finishReason === null ? [] : [usage])]
    .map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('');
  return { body: finishReason === null ? body : body + 'data: [DONE]\n\n', contentType: 'text/event-stream' };
}

function routeError(retryable: boolean) {
  return {
    status: 503,
    body: JSON.stringify({ error: {
      type: 'server_error', code: 'upstream', message: 'Fixture route unavailable',
      retry: { retryable, reason: 'upstream' }
    } }),
    contentType: 'application/json'
  };
}

interface FixtureResponse { status?: number; body: string; contentType: string }
type FixtureRequest = {
  turnId: string | string[] | undefined;
  sessionId: string | string[] | undefined;
  messages: Array<{ role: string; content: string }>;
  statusReads: number;
};
type PiEvent = { type: string; message?: { role: string; stopReason?: string; content?: unknown; errorMessage?: string } };

async function runFixture(prompts: string[], respond: (request: FixtureRequest, index: number) => FixtureResponse, provider = 'grunt') {
  const cwd = await mkdtemp(join(tmpdir(), 'grunt-pi-retry-'));
  const requests: FixtureRequest[] = [];
  let statusReads = 0;
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/retry-status') {
      req.resume();
      statusReads += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ready: true }));
      return;
    }
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const request = {
      turnId: req.headers['x-grunt-turn-id'], sessionId: req.headers['x-grunt-session-id'],
      messages: (JSON.parse(body) as { messages: FixtureRequest['messages'] }).messages,
      statusReads
    };
    const reply = respond(request, requests.push(request) - 1);
    res.writeHead(reply.status ?? 200, { 'Content-Type': reply.contentType });
    res.end(reply.body);
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    const env = {
      ...process.env, PI_CODING_AGENT_DIR: cwd, GRUNT_CONFIG_DIR: cwd, GRUNT_PI_RESUME_STEER: '1',
      GRUNT_PI_RECEIPTS: '0', GRUNT_PI_VERITASERUM: '0', GRUNT_PI_CARRYOVER: '0'
    };
    await configurePi(address.port, { env });
    if (provider !== 'grunt') {
      const path = join(cwd, 'models.json');
      const models = JSON.parse(await readFile(path, 'utf8'));
      const grunt = models.providers.grunt;
      models.providers[provider] = { ...grunt, models: [{ ...grunt.models[0], id: provider, name: provider }] };
      await writeFile(path, JSON.stringify(models));
    }
    const retry = JSON.stringify({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 20, provider: { maxRetries: 2 } } });
    const settings = join(cwd, 'settings.json');
    await writeFile(settings, retry);
    const child = run('pi', [
      '--offline', '--no-context-files', '--no-prompt-templates', '--no-skills', '--tools', 'bash',
      '--thinking', 'off', '--provider', provider, '--model', provider, '--mode', 'json',
      '--session-dir', join(cwd, 'sessions'), ...prompts
    ], { cwd, env, timeout: 12_000 });
    child.child.stdin?.end();
    const { stdout } = await child;
    expect(await readFile(settings, 'utf8')).toBe(retry);
    const events = stdout.trim().split('\n').map(line => JSON.parse(line) as PiEvent);
    const effects = await readFile(join(cwd, 'effects.txt'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    return { requests, statusReads, events, effects };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd, { force: true, recursive: true });
  }
}

it.skipIf(!hasPi)('allows normal tool continuation and stops retries after the tool runs', async () => {
  const { requests, events, statusReads, effects } = await runFixture(['Run the tool.', 'Answer the next turn.'], (_request, index) => {
    if (index === 0) return stream({ tool_calls: [{
      index: 0, id: 'fixture_bash', type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: "printf 'once\\n' >> effects.txt", timeout: 10 }) }
    }] }, 'tool_calls');
    if (index === 1) return routeError(true);
    return stream({ content: 'Next turn completed.' }, 'stop');
  });

  expect(effects).toBe('once\n');
  expect(requests).toHaveLength(3);
  expect(requests[1]!.messages.at(-1)?.role).toBe('tool');
  expect(statusReads).toBe(0);
  expect(events.some(event => event.type === 'auto_retry_start')).toBe(false);
  expect(events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({
    role: 'assistant', stopReason: 'error', errorMessage: expect.stringContaining('existing tool results')
  }) }));
  expect(events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({
    role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Next turn completed.' }]
  }) }));
  const [first, toolContinuation, next] = requests;
  expect(first!.turnId).toMatch(uuidV4);
  expect(toolContinuation!.turnId).toBe(first!.turnId);
  expect(next!.turnId).toMatch(uuidV4);
  expect(next!.turnId).not.toBe(first!.turnId);
  expect(first!.sessionId).toBeTruthy();
  expect(requests.map(request => request.sessionId)).toEqual(requests.map(() => first!.sessionId));
}, 15_000);

it.skipIf(!hasPi)('uses Grunt route recovery before output and keeps the same turn id', async () => {
  const { requests, events } = await runFixture(['Wait for a route.'], (_request, index) =>
    index === 0 ? routeError(true) : stream({ content: 'Recovered.' }, 'stop')
  );
  expect(requests).toHaveLength(2);
  expect(requests[0]!.statusReads).toBe(0);
  expect(requests[1]!.statusReads).toBeGreaterThan(0);
  expect(requests[0]!.turnId).toMatch(uuidV4);
  expect(requests[1]!.turnId).toBe(requests[0]!.turnId);
  expect(events.some(event => event.type === 'auto_retry_start')).toBe(false);
}, 15_000);

it.skipIf(!hasPi)('honors a terminal Grunt route error with Pi retries enabled', async () => {
  const { requests, events, statusReads } = await runFixture(['Request a terminal route.'], () => routeError(false));
  expect(requests).toHaveLength(1);
  expect(statusReads).toBe(0);
  expect(events.some(event => event.type === 'auto_retry_start')).toBe(false);
  expect(events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({
    role: 'assistant', stopReason: 'error', errorMessage: expect.stringContaining('Check Grunt status')
  }) }));
}, 15_000);

it.skipIf(!hasPi)('preserves a length stop at the model output limit', async () => {
  const { requests, events } = await runFixture(['Use the allowed output.'], () =>
    stream({ content: 'Reached the output limit.' }, 'length', 65536)
  );
  expect(requests).toHaveLength(1);
  expect(events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({
    role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: 'Reached the output limit.' }]
  }) }));
}, 15_000);

it.skipIf(!hasPi)('keeps partial text when Pi would recover a premature length stop', async () => {
  const { requests, events } = await runFixture(['Start a session.', 'Stream part of an answer.'], (_request, index) =>
    index === 0 ? stream({ content: 'First answer.' }, 'stop') : stream({ content: 'Partial answer.' }, 'length')
  );
  expect(requests).toHaveLength(2);
  expect(events).toContainEqual(expect.objectContaining({ type: 'message_end', message: expect.objectContaining({
    role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'Partial answer.' }]
  }) }));
}, 15_000);

it.skipIf(!hasPi)('leaves other providers with their configured retries and without Grunt headers', async () => {
  const { requests, events } = await runFixture(['Stream something.'], (_request, index) =>
    index < 2 ? stream({ content: 'Interrupted.' }, null) : stream({ content: 'Native retry completed.' }, 'stop'), 'other'
  );
  expect(requests).toHaveLength(3);
  expect(requests.every(request => request.turnId === undefined && request.sessionId === undefined)).toBe(true);
  expect(events.filter(event => event.type === 'auto_retry_start')).toHaveLength(2);
}, 15_000);
