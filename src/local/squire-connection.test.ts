import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectSignupBrowser } from './squire-connect.js';
import { BrowserSquire } from './setup.js';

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

it.each(['active', 'revoked', 'expired', 'missing-token'])('uses standing Squire grants across setup runs with a prior %s grant', async status => {
  const reference = 'vault://squire/test-key';
  const metadata = join(directory, 'grants.json');
  const calls = join(directory, 'tool-calls.jsonl');
  await writeFile(metadata, '[]');
  await writeFile(join(packageDir, 'dist', 'bin.js'), `
    import { appendFile, readFile, writeFile } from 'node:fs/promises';
    import { createRequire } from 'node:module';
    const require = createRequire(${JSON.stringify(import.meta.url)});
    if (process.argv[2] === 'connect') {
      console.log(JSON.stringify({ state: 'connected', terminal: true, account: { providers: ['google'] } }));
    } else {
      const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
      const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
      const { CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
      const server = new Server({ name: 'test-squire', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
        await appendFile(${JSON.stringify(calls)}, JSON.stringify(params) + '\\n');
        const grants = JSON.parse(await readFile(${JSON.stringify(metadata)}, 'utf8'));
        let result;
        if (params.name === 'list_credentials') {
          result = { credentials: [{ service: 'test', reference: ${JSON.stringify(reference)}, field_names: ['api_key'] }] };
        } else if (params.name === 'list_app_access') {
          result = { grants: grants.filter(grant => grant.status === 'active') };
        } else if (params.name === 'grant_app_access') {
          const grant_id = 'g_' + String(grants.length + 1).padStart(20, '0');
          const summary = { grant_id, label: params.arguments.label, credential_ref: params.arguments.reference, status: 'active' };
          await writeFile(${JSON.stringify(metadata)}, JSON.stringify([...grants, summary]));
          result = { ...summary, base_url: 'https://trusty-squire-api.fly.dev/v1/egress/' + grant_id, token: 'synthetic-' + grant_id };
        } else throw new Error('Unexpected tool');
        return { content: [], structuredContent: result };
      });
      await server.connect(new StdioServerTransport());
    }
  `);
  async function runSetup() {
    const squire = new BrowserSquire({ directory, squireOptions: options().options });
    try {
      await squire.connect();
      const [credential] = await squire.credentials.list();
      expect(credential?.reference).toBe(reference);
      return await squire.credentials.grant(credential!.reference);
    } finally {
      await squire.close();
    }
  }

  const first = await runSetup();
  const [grant] = JSON.parse(await readFile(metadata, 'utf8'));
  const location = join(directory, 'squire-grants');
  const entry = (await readdir(location)).find(file => file.endsWith('.json'));
  expect(entry).toBeDefined();
  if (process.platform !== 'win32') expect((await stat(join(location, entry!))).mode & 0o777).toBe(0o600);
  const needsReplacement = status === 'revoked' || status === 'expired';
  if (needsReplacement) await writeFile(metadata, JSON.stringify([{ ...grant, status }]));
  if (status === 'missing-token') {
    await rm(join(location, entry!));
    await expect(runSetup()).rejects.toThrow('has no matching local token');
  } else if (needsReplacement) {
    expect(await runSetup()).not.toEqual(first);
  } else {
    expect(await runSetup()).toEqual(first);
  }
  const requests = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(requests.filter(request => request.name === 'list_app_access')).toEqual([
    { name: 'list_app_access', arguments: { active_only: true } },
    { name: 'list_app_access', arguments: { active_only: true } },
  ]);
  expect(requests.filter(request => request.name === 'grant_app_access')).toEqual(Array.from({ length: needsReplacement ? 2 : 1 }, () => ({
    name: 'grant_app_access', arguments: { reference, label: 'Grunt' },
  })));
  expect(requests.some(request => request.name === 'revoke_app_access')).toBe(false);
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
