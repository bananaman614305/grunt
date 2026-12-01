import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OpenCode } from './opencode.js';
import { idleEvents, opencodeCatalog } from './fixtures/opencode-events.js';

let directory: string;
const sources: OpenCode[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-opencode-idle-'));
  const script = '#!' + process.execPath + '\n' + `
const fs=require('node:fs'), {spawn}=require('node:child_process');
const child=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});console.log("ready");setInterval(()=>{},1000)'],{stdio:['ignore','pipe','ignore']});
child.stdout.once('data',()=>{fs.appendFileSync(process.env.GRUNT_TEST_PID_LOG,JSON.stringify({pid:process.pid,child:child.pid})+'\\n');console.log('http://127.0.0.1:19777')});
setInterval(()=>{},1000);
`;
  await writeFile(join(directory, 'opencode'), script, { mode: 0o700 });
  vi.stubEnv('PATH', directory + ':' + process.env.PATH);
  vi.stubEnv('GRUNT_TEST_PID_LOG', join(directory, 'pids'));
});
afterEach(async () => {
  const rows = await pids().catch(() => []);
  await Promise.all(sources.splice(0).map(source => source.close()));
  // Keep the inert fixture contained even when testing the unfixed lifecycle.
  for (const row of rows) for (const pid of [row.child, row.pid]) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* Already reaped. */ }
  }
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const request = { model: 'opencode', cwd: '/tmp', messages: [{ role: 'user', content: 'First.' }], tools: [], stream: false };
const fetcher: typeof fetch = async url => {
  const path = new URL(String(url)).pathname;
  if (path === '/event') return idleEvents();
  return Response.json({ id: 'persisted_session', parts: [{ type: 'text', text: 'OK' }] });
};
function source(options: ConstructorParameters<typeof OpenCode>[0] = {}) {
  const result = new OpenCode({ fetcher, catalogFetcher: async () => opencodeCatalog(['deepseek-v4.1-flash-free']), ...options }); sources.push(result); return result;
}
function complete(value: OpenCode, signal = AbortSignal.timeout(5000), messages = request.messages) {
  return value.complete({ ...request, messages }, signal);
}
async function pids(): Promise<{ pid: number; child: number }[]> {
  return (await readFile(join(directory, 'pids'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}
function running(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function stopped(pid: number) {
  // A killed orphan can briefly remain a zombie until its subreaper reaps it.
  if (!running(pid)) return true;
  if (process.platform === 'linux') {
    try { return /\) Z /.test(await readFile(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
  }
  return false;
}

it.skipIf(process.platform === 'win32')('reclaims each owned worker and its TERM-resistant descendants before returning', async () => {
  const value = source();
  await complete(value);
  const [first] = await pids();
  await vi.waitFor(async () => expect(await stopped(first.pid)).toBe(true));
  await vi.waitFor(async () => expect(await stopped(first.child)).toBe(true));
  await complete(value, AbortSignal.timeout(5000), [...request.messages, { role: 'assistant', content: 'OK' }, { role: 'user', content: 'Again.' }]);
  expect(await pids()).toHaveLength(2);
});

it.skipIf(process.platform === 'win32')('stops active workers and waits for cleanup during shutdown', async () => {
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const value = source({ fetcher: async (url, init) => {
    if (!String(url).endsWith('/message')) return fetcher(url, init);
    entered();
    return new Promise<Response>((_, reject) => {
      const signal = init!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  } });
  const outcome = complete(value).catch(error => error);
  await ready;
  const [first] = await pids();
  await value.close();
  expect(await outcome).toMatchObject({ code: 'cancelled' });
  await vi.waitFor(async () => expect(await stopped(first.pid)).toBe(true));
  await vi.waitFor(async () => expect(await stopped(first.child)).toBe(true));
  await expect(complete(value)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await pids()).toHaveLength(1);
});
