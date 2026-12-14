import { copyFile, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs';
import * as promises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Codex } from './codex.js';
import { Sources } from './source.js';
import { configure } from './source-factory.js';
import { bundledRegistry } from '../registry.js';
import { createLocalApp } from './api.js';

vi.mock('node:fs/promises', async importOriginal => {
  const original = await importOriginal<typeof promises>();
  return Object.fromEntries(Object.entries(original).map(([key, value]) => [key, typeof value === 'function' ? vi.fn(value) : value]));
});
vi.mock('node:fs', async importOriginal => {
  const original = await importOriginal<typeof fs>();
  return Object.fromEntries(Object.entries(original).map(([key, value]) => [key, key.endsWith('Sync') && typeof value === 'function' ? vi.fn(value) : value]));
});
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'grunt-codex-'));
  await copyFile(new URL('./fixtures/fake-codex.cjs', import.meta.url), join(dir, 'codex'));
  await chmod(join(dir, 'codex'), 0o755);
  vi.stubEnv('PATH', `${dir}:${process.env.PATH}`);
  vi.stubEnv('FAKE_CODEX_CALLS', join(dir, 'calls'));
  vi.stubEnv('FAKE_CODEX_MODE', '');
  vi.stubEnv('FAKE_CODEX_LOGIN', '');
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });
const request = () => ({ model: 'codex', messages: [{ role: 'user', content: '  exact prompt\n' }], tools: [], cwd: dir, stream: false });
const calls = async () => (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));

it.each(['Logged in using ChatGPT', 'Logged in using an API key', 'Not logged in'])('advertises only ChatGPT logins (%s)', async login => {
  vi.stubEnv('FAKE_CODEX_LOGIN', login);
  const source = new Codex();
  expect(await source.available()).toBe(login === 'Logged in using ChatGPT');
  const res = await createLocalApp(new Sources([source])).request('http://localhost:8788/v1/models');
  const body = await res.json();
  expect(body.data.some((m: { id: string }) => m.id === 'codex')).toBe(login === 'Logged in using ChatGPT');
  if (login !== 'Logged in using ChatGPT') await expect(source.complete(request(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'logged_out' });
});
it('handles a missing binary without changing the free source chain', async () => {
  vi.stubEnv('PATH', dir + '/missing');
  expect(await new Codex().available()).toBe(false);
  await expect(new Codex().complete(request(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'not_installed' });
  expect(configure({}).sources.map(s => s.id)).toEqual(bundledRegistry.adapters.map(adapter => adapter.id));
});
it('passes exact text and cwd, parses only the final agent text, and resumes through the API', async () => {
  const source = new Codex({ model: 'custom' });
  const app = createLocalApp(new Sources([source]));
  const req = request();
  const send = async () => {
    const res = await app.request('http://localhost:8788/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-grunt-cwd': dir }, body: JSON.stringify(req) });
    expect(res.status).toBe(200);
    return (await res.json()).choices[0].message.content;
  };
  expect(await send()).toBe('  exact prompt\n');
  req.messages.push({ role: 'assistant', content: '  exact prompt\n' }, { role: 'user', content: '-- exact follow-up\n' });
  expect(await send()).toBe('-- exact follow-up\n');
  const invocations = await calls();
  expect(invocations.map(c => c.args)).toEqual([
    ['exec', '--json', '--sandbox', 'workspace-write', '-m', 'custom', '-'],
    ['exec', '--json', '--sandbox', 'workspace-write', '-m', 'custom', 'resume', 'thread-one', '-']
  ]);
  expect(invocations.every(c => c.cwd === dir)).toBe(true);
});
it('maps a usage limit after Codex dispatch to quota without replaying uncertain work', async () => {
  vi.stubEnv('FAKE_CODEX_MODE', 'quota');
  const source = new Codex(), free = vi.fn(async () => ({ text: 'free answer' }));
  await expect(source.complete(request(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'quota' });
  const sources = new Sources([source, { id: 'free', available: async () => true, complete: free }]);
  await expect(sources.complete({ ...request(), model: 'grunt' }, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'quota', replay: 'unsafe' });
  await expect(sources.complete(request(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'quota' });
  expect(free).not.toHaveBeenCalled();
});
it('kills the child on cancellation', async () => {
  vi.stubEnv('FAKE_CODEX_MODE', 'wait');
  const controller = new AbortController();
  const pending = new Codex().complete(request(), controller.signal);
  const rejected = expect(pending).rejects.toBeInstanceOf(DOMException);
  await vi.waitFor(async () => expect((await calls()).length).toBe(1));
  const pid = (await calls())[0].pid;
  controller.abort(); await rejected;
  await expect(pending).rejects.toBe(controller.signal.reason);
  expect(() => process.kill(pid, 0)).toThrow();
});
it('stops helper processes Codex started when the request is cancelled', async () => {
  vi.stubEnv('FAKE_CODEX_MODE', 'wait-helper');
  const controller = new AbortController();
  const pending = new Codex().complete(request(), controller.signal);
  const rejected = expect(pending).rejects.toBeInstanceOf(DOMException);
  await vi.waitFor(async () => expect((await calls()).length).toBe(1));
  const { helper } = (await calls())[0];
  try {
    controller.abort(); await rejected;
    await vi.waitFor(() => expect(() => process.kill(helper, 0)).toThrow());
  } finally { try { process.kill(helper, 'SIGKILL'); } catch { /* Already stopped. */ } }
});
it('reports a Codex binary that cannot start as not installed', async () => {
  await writeFile(join(dir, 'codex'), '#!/nonexistent/interpreter\n', { mode: 0o755 });
  await expect(new Codex().complete(request(), AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'not_installed' });
});
it('does not open files in Codex home from the grunt process', async () => {
  vi.stubEnv('CODEX_HOME', join(dir, 'codex-home'));
  const watched = ['readFile', 'open', 'readdir', 'realpath', 'access', 'stat'] as const;
  const spies = watched.flatMap(name => [vi.mocked(promises[name]), vi.mocked(fs[`${name}Sync`])]);
  expect(await new Codex().available()).toBe(true);
  expect(await new Codex().complete(request(), AbortSignal.timeout(5000))).toEqual({ text: '  exact prompt\n' });
  for (const spy of spies) for (const args of spy.mock.calls) expect(String(args[0])).not.toContain('codex-home');
});

it('never launches Codex for default-config API requests', async () => {
  await writeFile(join(dir, 'codex'), '#!/bin/sh\ntouch "$FAKE_CODEX_CALLS"\nexit 99\n');
  const fetcher = vi.fn(async () => Response.json({ choices: [{ message: { content: 'free answer' } }] }));
  vi.stubGlobal('fetch', fetcher);
  try {
    const sources = configure({});
    for (const source of sources.sources) { vi.spyOn(source, 'available').mockResolvedValue(true); vi.spyOn(source, 'complete').mockResolvedValue({ text: 'free answer' }); }
    const app = createLocalApp(sources);
    for (const model of ['grunt', 'codex']) {
      const res = await app.request('http://localhost:8788/v1/chat/completions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say hello' }] })
      });
      expect(res.status).toBe(200);
      expect((await res.json()).choices[0].message.content).toBe('free answer');
    }
    expect(sources.sources.map(s => s.id)).toEqual(bundledRegistry.adapters.map(adapter => adapter.id));
    expect(fs.existsSync(join(dir, 'calls'))).toBe(false);
    expect(configure({ GRUNT_SOURCES: 'opencode,codex' }).sources.map(s => s.id)).toEqual(['opencode', 'codex']);
  } finally { vi.unstubAllGlobals(); }
});
