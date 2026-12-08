import type { ModelRequest } from './source.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { publicRepositoryLookup } from './public-repository.js';

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'grunt-visibility-'));
  execFileSync('git', ['init', '-q'], { cwd });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));
function origin(url: string) {
  execFileSync('git', ['config', 'remote.origin.url', url], { cwd });
}

it('checks public visibility without credentials and rechecks a private flip after expiry', async () => {
  origin('git@github.com:Owner/Repo.git');
  let time = 0;
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ private: false })).mockResolvedValueOnce(Response.json({ private: true }));
  const lookup = publicRepositoryLookup(fetcher, () => time);
  expect(await lookup(cwd)).toBe(true);
  origin('https://github.com/owner/repo');
  expect(await lookup(cwd)).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith('https://api.github.com/repos/owner/repo', expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
  time += 3600000;
  expect(await lookup(cwd)).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([404, 403, 429, 500, 'offline', 'malformed'])('fails closed for %s', async outcome => {
  origin('ssh://git@github.com/owner/repo.git');
  const lookup = publicRepositoryLookup(async () => {
    if (outcome === 'offline') throw new Error('offline');
    return typeof outcome === 'number' ? new Response(null, { status: outcome }) : Response.json({});
  });
  expect(await lookup(cwd)).toBe(false);
});

it('performs no network request for missing or non-GitHub origins', async () => {
  const fetcher = vi.fn();
  const lookup = publicRepositoryLookup(fetcher);
  expect(await lookup(cwd)).toBe(false);
  origin('https://github.com.example.org/owner/repo');
  expect(await lookup(cwd)).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it('uses client cwd metadata and respects explicit visibility for completions', async () => {
  const { Sources } = await import('./source.js');
  const { createLocalApp } = await import('./api.js');
  const complete = vi.fn(async (_request: ModelRequest, _signal: AbortSignal) => ({ text: 'ok' }));
  const sources = new Sources([{ id: 'probe', available: async () => true, complete }]);
  origin('https://github.com/owner/repo.git');
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ private: false }));
  try {
    const app = createLocalApp(sources);
    for (const [role, header, expected] of [
      ['user', undefined, false], ['developer', undefined, true], ['developer', 'private', false], ['user', 'public', true]
    ] as const) {
      await app.request('http://localhost:8788/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', ...(header ? { 'x-grunt-context': header } : {}) },
        body: JSON.stringify({ model: 'probe', messages: [{ role, content: '<environment_context><cwd>' + cwd + '</cwd></environment_context>' }, { role: 'user', content: 'hello' }] })
      });
      expect(complete).toHaveBeenLastCalledWith(expect.objectContaining({ cwd, ...(expected ? { publicContext: true } : {}) }), expect.any(AbortSignal), expect.any(Function), expect.any(Function));
      if (!expected) expect(complete.mock.lastCall?.[0]).not.toHaveProperty('publicContext', true);
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  } finally { fetcher.mockRestore(); await sources.close(); }
});

it('requires configured and rewritten origins to name the same GitHub repository', async () => {
  const github = 'https://github.com/owner/repo';
  const other = 'https://example.org/owner/repo';
  const fetcher = vi.fn(async () => Response.json({ private: false }));
  const lookup = publicRepositoryLookup(fetcher);
  origin(github);
  expect(await lookup(cwd)).toBe(true);
  for (const [from, to] of [[other, github], [github, other], [github, github + '-different']] as const) {
    origin(from);
    const rule = 'url.' + to + '.insteadOf';
    execFileSync('git', ['config', rule, from], { cwd });
    expect(await lookup(cwd)).toBe(false);
    execFileSync('git', ['config', '--unset', rule], { cwd });
  }
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('routes the captured Codex Responses request as public only with matching harness metadata', async () => {
  const { Sources } = await import('./source.js');
  const { createLocalApp } = await import('./api.js');
  const complete = vi.fn(async (_request: ModelRequest) => ({ text: 'bridge works 42' }));
  const sources = new Sources([{ id: 'probe', available: async () => true, complete }]);
  origin('https://github.com/owner/repo.git');
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ private: false }));
  try {
    const app = createLocalApp(sources);
    const fixture = readFileSync(new URL('./fixtures/codex.json', import.meta.url), 'utf8');
    const body = JSON.parse(fixture.replace('/tmp/grunt-harness-cwd', cwd));
    const marker = (path: string, role = 'developer') => ({ role, content: 'grunt-codex-cwd=' + Buffer.from(path).toString('base64url') });
    const instruction = { role: 'developer', content: 'grunt-codex-cwd=example\nKeep this instruction intact.' };
    const ordinary = await app.request('http://localhost:8788/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, input: [...body.input, instruction], model: 'probe' })
    });
    expect(ordinary.status).toBe(200);
    await ordinary.text();
    expect(complete.mock.lastCall?.[0].messages).toContainEqual(instruction);
    for (const { header, input, expected } of [
      { header: cwd, input: body.input, expected: true },
      { header: cwd + '-other', input: body.input, expected: false },
      { input: body.input, expected: false },
      { input: [...body.input, { role: 'developer', content: 'Working directory: ' + cwd }], expected: false },
      { input: [...body.input, marker(cwd)], expected: true },
      { input: [...body.input, marker(cwd + '-other')], expected: false },
      { input: [...body.input, marker(cwd, 'user')], expected: false },
      { input: [marker(cwd), ...body.input], expected: false },
      { header: cwd + '-other', input: [...body.input, marker(cwd)], expected: false },
      { header: cwd, input: [...body.input, marker(cwd + '-other')], expected: false }
    ]) {
      const response = await app.request('http://localhost:8788/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-grunt-cwd-source': 'codex-hook', ...(header ? { 'x-grunt-cwd': header } : {}) },
        body: JSON.stringify({ ...body, input, model: 'probe' })
      });
      expect(response.status).toBe(200);
      await response.text();
      expect(complete.mock.lastCall?.[0].publicContext === true).toBe(expected);
      expect(complete.mock.lastCall?.[0].messages.filter(message => message.role === 'developer'))
        .not.toContainEqual(expect.objectContaining({ content: expect.stringMatching(/^grunt-codex-cwd=/) }));
    }
  } finally { fetcher.mockRestore(); await sources.close(); }
});
