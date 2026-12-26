import { afterEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { wireCodec } from './api-codecs.js';
import { sanitizeDiagnosticEvent } from './diagnostic-types.js';
import { createLocalApp, decode } from './api.js';
import { claudeContext } from './claude-context.js';
import { claudeHistory } from './fixtures/claude-history.js';
import { Sources } from './source.js';

afterEach(() => vi.unstubAllEnvs());

it('measures exact repeated UTF-8 text without exposing content or modifying the transcript', () => {
  const original = claudeHistory(12);
  const snapshot = structuredClone(original);
  const measured = claudeContext(original, false);
  expect(measured.body).toBe(original);
  const request = decode(original, 'messages');
  const results = request.messages.filter(message => message.role === 'tool');
  expect(measured.counts).toEqual({
    repeatedTextResults: 11, repeatedTextBytes: Buffer.byteLength(String(results[0]!.content)) * 11,
    eligibleReadResults: 7, eligibleReadBytesSaved: expect.any(Number), projectedReadBytesSaved: 0
  });
  const projected = claudeContext(original, true);
  expect(projected.counts.projectedReadBytesSaved).toBe(Buffer.byteLength(JSON.stringify(original)) - Buffer.byteLength(JSON.stringify(projected.body)));
  for (const result of results.slice(1, -4)) result.content = '[Identical Read result to read_0]';
  expect(decode(projected.body, 'messages')).toEqual(request);
  expect(original).toEqual(snapshot);
});

it.each([
  { is_error: true }, { content: '[RECEIPT abc]' + 'x'.repeat(8000) }, { content: 'Error: ' + 'x'.repeat(8000) },
  { content: [{ type: 'image', source: {} }] }, { content: [{ type: 'text', text: 'x'.repeat(8000), citations: [] }] },
  { content: 'small' }, { metadata: {} }
])('leaves protected results unchanged %#', extra => {
  const body = claudeHistory(12);
  for (const message of body.messages) if (message.role === 'user' && Array.isArray(message.content)) Object.assign(message.content[0]!, extra);
  expect(claudeContext(body, true).body).toBe(body);
});

it('protects cache prefixes, ambiguous IDs, short histories and unmatched reads', () => {
  const body = claudeHistory(12);
  const block = (i: number) => body.messages[i]!.content[0] as Record<string, unknown>;
  block(6).cache_control = { type: 'ephemeral' };
  block(7).name = 'Bash';
  block(9).input = { file_path: '/src/other.ts' };
  block(12).content += ' ';
  expect(claudeContext(body, true).counts.eligibleReadResults).toBe(2);
  block(13).id = 'read_0';
  expect(claudeContext(body, true).body).toBe(body);
  const short = claudeHistory(6);
  expect(claudeContext(short, true).body).toBe(short);
  const cached = { ...claudeHistory(12), cache_control: { type: 'ephemeral' } };
  expect(claudeContext(cached, true).body).toBe(cached);
});

it.each([
  ['claude-cli/2', undefined, false], ['other', 'project', false], ['claude-cli/2', 'project', true]
] as const)('gates projection for %s with mode %s', async (agent, mode, reduced) => {
  vi.stubEnv('GRUNT_CLAUDE_CONTEXT', mode);
  let result: unknown;
  const pool = new Sources([{ id: 'fixture', available: async () => true, complete: async request => {
    result = request.messages.filter(m => m.role === 'tool')[1]?.content;
    return { text: 'done' };
  } }]);
  const response = await createLocalApp(pool).request('http://127.0.0.1:8788/v1/messages', {
    method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': agent }, body: JSON.stringify(claudeHistory(12))
  });
  expect(response.status).toBe(200);
  expect(String(result)).toMatch(reduced ? /^\[Identical Read result/ : /export const value3/);
});

it('retains only nonnegative aggregate counts in diagnostics', () => {
  const body = claudeHistory(12);
  const composition = { ...wireCodec('messages').measureComposition(body), ...claudeContext(body, false).counts };
  const event = sanitizeDiagnosticEvent({
    version: 1, type: 'request.start', kind: 'user', id: randomUUID(), requestId: randomUUID(), at: Date.now(),
    requestComposition: { ...composition, repeatedTextResults: -1, fingerprint: 'SECRET', projectedReadBytesSaved: 'SECRET' }
  });
  const { repeatedTextResults, projectedReadBytesSaved, ...valid } = composition;
  expect(repeatedTextResults).toBe(11);
  expect(projectedReadBytesSaved).toBe(0);
  expect(event?.requestComposition).toEqual(valid);
});
