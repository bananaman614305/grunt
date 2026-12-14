import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_SQUIRE_PROFILE, connectSignupBrowser, resolveGruntSquireProfile } from './squire-connect.js';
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
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', '');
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
  expect(await connection.openSession({ url: 'https://example.com' })).toEqual({
    url: 'https://example.com',
    profile: DEFAULT_SQUIRE_PROFILE,
  });
});

it.each([
  { label: 'default grunt profile', configured: undefined, expectedEnv: 'grunt', expectedSessionProfile: 'grunt', expectsOpencodeTarget: false },
  { label: 'custom TRUSTY_SQUIRE_PROFILE override', configured: '  testing  ', expectedEnv: 'testing', expectedSessionProfile: 'testing', expectsOpencodeTarget: false },
  { label: 'explicit default profile opt-in', configured: 'default', expectedEnv: 'default', expectedSessionProfile: undefined, expectsOpencodeTarget: true },
])('applies $label uniformly across connect, server, and openSession', async ({ configured, expectedEnv, expectedSessionProfile, expectsOpencodeTarget }) => {
  expect(resolveGruntSquireProfile({ TRUSTY_SQUIRE_PROFILE: configured })).toBe(expectedEnv);
  const invocations = join(directory, 'invocations.jsonl');
  await writeFile(join(packageDir, 'dist', 'bin.js'), `
    import { appendFile } from 'node:fs/promises';
    import { createRequire } from 'node:module';
    const require = createRequire(${JSON.stringify(import.meta.url)});
    await appendFile(${JSON.stringify(invocations)}, JSON.stringify({
      argv: process.argv.slice(2),
      profile: process.env.TRUSTY_SQUIRE_PROFILE,
      identity: process.env.TRUSTY_SQUIRE_AGENT_IDENTITY,
    }) + '\\n');
    if (process.argv[2] === 'connect') {
      console.log(JSON.stringify({ state: 'connected', terminal: true, account: { providers: ['google'] } }));
    } else {
      const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
      const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
      const { CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
      const server = new Server({ name: 'test-squire', version: '1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [], structuredContent: { credentials: [] } }));
      await server.connect(new StdioServerTransport());
    }
  `);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (configured === undefined) delete env.TRUSTY_SQUIRE_PROFILE;
  else env.TRUSTY_SQUIRE_PROFILE = configured;

  const base = options();
  const connection = await connectSignupBrowser({
    ...base,
    options: { ...base.options, env },
    noHuman: true,
  });
  expect(await connection.openSession({ url: 'https://example.com' })).toEqual({
    url: 'https://example.com',
    ...(expectedSessionProfile ? { profile: expectedSessionProfile } : {}),
  });
  expect(await connection.openSession({ url: 'https://example.com', profile: 'caller-explicit' })).toEqual({
    url: 'https://example.com',
    profile: 'caller-explicit',
  });
  expect(await connection.openSession({ url: 'https://example.com', ephemeral: true })).toEqual({
    url: 'https://example.com',
    ephemeral: true,
  });

  const vault = await connection.openVault!();
  try {
    await vault.call('list_credentials', { fields: 'summary' });
  } finally {
    await vault.close();
  }

  const recorded = (await readFile(invocations, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {
    argv: string[];
    profile?: string;
    identity?: string;
  });
  expect(recorded).toHaveLength(2);
  expect(recorded[0]).toMatchObject({ profile: expectedEnv });
  expect(recorded[0]!.argv).toContain('connect');
  expect(recorded[0]!.argv).toContain('--json');
  expect(recorded[0]!.argv.includes('--target=opencode')).toBe(expectsOpencodeTarget);
  expect(recorded[1]).toEqual({
    argv: ['server'],
    profile: expectedEnv,
    identity: 'grunt setup',
  });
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
  if (status === 'revoked' || status === 'expired') await writeFile(metadata, JSON.stringify([{ ...grant, status }]));
  if (status === 'missing-token') await rm(join(location, entry!));

  const second = await runSetup();
  if (status === 'active') expect(second).toEqual(first);
  else expect(second).not.toEqual(first);
  if (status === 'missing-token') expect(await runSetup()).toEqual(second);

  const requests = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(requests.filter(request => request.name === 'list_app_access')).toEqual(Array.from({ length: status === 'missing-token' ? 3 : 2 }, () => ({
    name: 'list_app_access', arguments: { active_only: true },
  })));
  expect(requests.filter(request => request.name === 'grant_app_access')).toEqual(Array.from({ length: status === 'active' ? 1 : 2 }, () => ({
    name: 'grant_app_access', arguments: { reference, label: 'Grunt' },
  })));
  expect(requests.some(request => request.name === 'revoke_app_access')).toBe(false);
});

it('passes an explicitly configured socket and resolved profile directly to the native client', async () => {
  const socketPath = join(directory, 'broker.sock');
  vi.stubEnv('TRUSTY_SQUIRE_BROKER_SOCKET', socketPath);
  const defaultConn = await connectSignupBrowser({ ...options(), noHuman: true });
  expect(await defaultConn.openSession({ url: 'https://example.com' })).toEqual({
    url: 'https://example.com',
    profile: 'grunt',
    socketPath,
  });

  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'testing');
  const customConn = await connectSignupBrowser({ ...options(), noHuman: true });
  expect(await customConn.openSession({ url: 'https://example.com' })).toEqual({
    url: 'https://example.com',
    profile: 'testing',
    socketPath,
  });

  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'default');
  const optOutConn = await connectSignupBrowser({ ...options(), noHuman: true });
  expect(await optOutConn.openSession({ url: 'https://example.com' })).toEqual({
    url: 'https://example.com',
    socketPath,
  });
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
