import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectSignupBrowser } from './squire-connect.js';

let directory: string;
let packageDir: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-squire-connect-'));
  packageDir = join(directory, 'package');
  await mkdir(join(packageDir, 'dist'), { recursive: true });
  await chmod(directory, 0o700);
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@trusty-squire/mcp', version: '1.4.0', type: 'module' }));
  await writeFile(join(packageDir, 'dist', 'client.js'), 'export function openSession(opts) { return opts; }\n');
  vi.stubEnv('TRUSTY_SQUIRE_BROKER_SOCKET', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const options = () => ({ directory, options: { packagedDir: packageDir, bundled: false, autoUpdate: false }, signal: new AbortController().signal });

async function report(value: object) {
  await writeFile(join(packageDir, 'dist', 'bin.js'), `console.log(JSON.stringify(${JSON.stringify(value)}));\n`);
}

it('uses a connected machine broker without opening a Grunt browser profile', async () => {
  const onSignInOpen = vi.fn();
  await report({ state: 'connected', terminal: true, account: { providers: ['google'] } });
  const connection = await connectSignupBrowser({ ...options(), noHuman: true, onSignInOpen });
  expect(connection.state).toBe('existing');
  expect(onSignInOpen).not.toHaveBeenCalled();
  expect(await connection.openSession({ url: 'https://example.com' })).toEqual({ url: 'https://example.com' });
});

it('passes an explicitly configured socket directly to the native client', async () => {
  const socketPath = join(directory, 'broker.sock');
  vi.stubEnv('TRUSTY_SQUIRE_BROKER_SOCKET', socketPath);
  const connection = await connectSignupBrowser({ ...options(), noHuman: true });
  expect(await connection.openSession({ url: 'https://example.com' })).toEqual({ url: 'https://example.com', socketPath });
});

it('stops unattended setup before opening a login ceremony', async () => {
  await writeFile(join(packageDir, 'dist', 'bin.js'), `
    if (process.argv.includes('--skip-browser')) console.log(JSON.stringify({state:'needs-sign-in', terminal:true}));
  `);
  const onSignInOpen = vi.fn();
  await expect(connectSignupBrowser({ ...options(), noHuman: true, onSignInOpen })).rejects.toThrow('needs human verification');
  expect(onSignInOpen).not.toHaveBeenCalled();
});

it('reports the live broker sign-in handoff once and observes cancellation', async () => {
  const controller = new AbortController();
  const url = 'https://connect.example/owner';
  await report({ state: 'needs-sign-in', terminal: true, browser_location: { kind: 'virtual', url } });
  const onSignInOpen = vi.fn(() => controller.abort(new Error('sign-in cancelled')));
  await expect(connectSignupBrowser({ ...options(), signal: controller.signal, noHuman: false, onSignInOpen })).rejects.toThrow(/abort|cancel/i);
  expect(onSignInOpen).toHaveBeenCalledExactlyOnceWith({ browserLocation: { kind: 'virtual', url } });
});

it('reaps a native connect process that ignores cancellation', async () => {
  const controller = new AbortController();
  const file = join(directory, 'child-pid');
  await writeFile(join(packageDir, 'dist', 'bin.js'), `
    import { writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 10000);
    writeFileSync(${JSON.stringify(file)}, String(process.pid));
  `);
  const connection = connectSignupBrowser({ ...options(), signal: controller.signal, noHuman: false });
  const stopped = expect(connection).rejects.toThrow('sign-in cancelled');
  const pid = await vi.waitFor(async () => Number(await readFile(file, 'utf8')));
  controller.abort(new Error('sign-in cancelled'));
  await stopped;
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
});
