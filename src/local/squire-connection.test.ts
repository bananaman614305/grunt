import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SQUIRE_CONNECT_COMMAND, SQUIRE_UPDATE_COMMAND } from './dependency-hints.js';
import { setupFailureReason } from './setup-failure.js';
import { DEFAULT_SQUIRE_PROFILE, connectSignupBrowser, resolveGruntSquireProfile } from './squire-connect.js';
import { BrowserSquire } from './setup.js';

type SqliteDatabaseCtor = new (path: string) => {
  exec(sql: string): void;
  close(): void;
};

async function loadBetterSqliteForTest(realSquireDir: string): Promise<SqliteDatabaseCtor> {
  const realSquireEntry = join(realSquireDir, 'dist', 'server.js');
  const req = createRequire(realSquireEntry);
  const tryLoad = () => {
    const Db = req('better-sqlite3') as SqliteDatabaseCtor;
    const probe = new Db(':memory:');
    probe.close();
    return Db;
  };
  try {
    return tryLoad();
  } catch {
    try {
      const sqliteNative = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'sqlite-native.js')).href) as {
        loadBetterSqlite3?: () => SqliteDatabaseCtor;
      };
      if (typeof sqliteNative.loadBetterSqlite3 === 'function') {
        return sqliteNative.loadBetterSqlite3();
      }
    } catch {
      // Fall through to workspace rebuild if prebuild-install is offline or unavailable.
    }
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
    const cleanEnv = { ...process.env };
    delete cleanEnv.npm_config_ignore_scripts;
    delete cleanEnv.NPM_CONFIG_IGNORE_SCRIPTS;
    execFileSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['rebuild', 'better-sqlite3'], {
      cwd: repoRoot,
      env: cleanEnv,
      stdio: 'pipe',
      timeout: 180_000,
    });
    for (const key of Object.keys(req.cache)) {
      if (key.includes('better-sqlite3') || key.includes('better_sqlite3')) delete req.cache[key];
    }
    return tryLoad();
  }
}

let directory: string;
let packageDir: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-squire-connect-'));
  packageDir = join(directory, 'package');
  await mkdir(join(packageDir, 'dist'), { recursive: true });
  await chmod(directory, 0o700);
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@trusty-squire/mcp', version: '1.4.1-rc.9', type: 'module' }));
  await writeFile(join(packageDir, 'dist', 'client.js'), 'export function openSession(opts) { return opts; }\n');
  await writeFile(
    join(packageDir, 'dist', 'profile-env.js'),
    'export function resolveProfileFromEnv(env = process.env) { const v = (env.TRUSTY_SQUIRE_PROFILE ?? "").trim(); return !v || v === "default" ? undefined : v; }\nexport async function resolveProfileAccountId(p) { return p; }\n'
  );
  vi.stubEnv('TRUSTY_SQUIRE_BROKER_SOCKET', '');
  vi.stubEnv('TRUSTY_SQUIRE_PROFILE', '');
  vi.stubEnv('TRUSTY_SQUIRE_ACCOUNT_ID', '');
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
  { label: 'missing', write: undefined, opens: true },
  { label: 'bound to the pinned account', write: { content: JSON.stringify({ version: 1, accountId: 'acc_pinned' }), mode: 0o600 }, opens: true },
  { label: 'bound to another account', write: { content: JSON.stringify({ version: 1, accountId: 'acc_other' }), mode: 0o600 }, error: /bound to account acc_other/ },
  { label: 'group-readable', write: { content: JSON.stringify({ version: 1, accountId: 'acc_pinned' }), mode: 0o640 }, error: /unsafe Trusty Squire account binding/, unixOnly: true },
  { label: 'non-directory profile path', profileFile: true, error: /unsafe Trusty Squire account binding/ },
  { label: 'malformed', write: { content: '{', mode: 0o600 }, error: /invalid Trusty Squire account binding/ },
  { label: 'missing its account', write: { content: JSON.stringify({ version: 1 }), mode: 0o600 }, error: /invalid Trusty Squire account binding/ },
])('checks a $label named profile binding before opening a pinned compatibility session', async ({ write, opens, error, unixOnly, profileFile }) => {
  // Windows protects these files with ACLs, not mode bits.
  if (unixOnly && process.platform === 'win32') return;
  const profilesDir = join(directory, 'profiles');
  if (profileFile) {
    await mkdir(profilesDir, { recursive: true, mode: 0o700 });
    await writeFile(join(profilesDir, 'grunt'), 'not a directory', { mode: 0o600 });
  } else {
    await mkdir(join(profilesDir, 'grunt'), { recursive: true, mode: 0o700 });
  }
  if (write) {
    const path = join(profilesDir, 'grunt', 'trusty-squire-broker-account.json');
    await writeFile(path, write.content, { mode: 0o600 });
    await chmod(path, write.mode);
  }
  await report({ state: 'connected', terminal: true, account: { providers: ['google'] } });
  const base = options();
  const connection = await connectSignupBrowser({ ...base, options: { ...base.options, env: { ...process.env, TRUSTY_SQUIRE_PROFILES_DIR: profilesDir } }, noHuman: true });
  const account = { accountId: 'acc_pinned', agentSessionToken: 'tok', apiBaseUrl: 'https://api.example.test' };
  const opened = connection.openSession({ url: 'https://example.com', account });
  if (opens) await expect(opened).resolves.toMatchObject({ profile: DEFAULT_SQUIRE_PROFILE, account });
  else await expect(opened).rejects.toThrow(error);
});

it.each([
  { label: 'default grunt profile', configured: undefined, expectedEnv: 'grunt', expectedSessionProfile: 'grunt', expectedAccountId: undefined },
  { label: 'custom TRUSTY_SQUIRE_PROFILE override', configured: '  testing  ', expectedEnv: 'testing', expectedSessionProfile: 'testing', expectedAccountId: undefined },
  { label: 'explicit default profile opt-in', configured: 'default', expectedEnv: 'default', expectedSessionProfile: undefined, expectedAccountId: 'acc_personal' },
])('applies $label uniformly across connect, server, and openSession', async ({ configured, expectedEnv, expectedSessionProfile, expectedAccountId }) => {
  expect(resolveGruntSquireProfile({ TRUSTY_SQUIRE_PROFILE: configured })).toBe(expectedEnv);
  const invocations = join(directory, 'invocations.jsonl');
  await writeFile(join(packageDir, 'dist', 'bin.js'), `
    import { appendFile } from 'node:fs/promises';
    import { createRequire } from 'node:module';
    const require = createRequire(${JSON.stringify(import.meta.url)});
    await appendFile(${JSON.stringify(invocations)}, JSON.stringify({
      argv: process.argv.slice(2),
      profile: process.env.TRUSTY_SQUIRE_PROFILE,
      accountId: process.env.TRUSTY_SQUIRE_ACCOUNT_ID,
      profileDir: process.env.TRUSTY_SQUIRE_PROFILE_DIR,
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TRUSTY_SQUIRE_ACCOUNT_ID: 'acc_personal',
    TRUSTY_SQUIRE_PROFILE_DIR: '/personal/chrome-profile',
  };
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
    accountId?: string;
    profileDir?: string;
    identity?: string;
  });
  expect(recorded).toHaveLength(2);
  expect(recorded[0]).toMatchObject({
    profile: expectedEnv,
    ...(expectedAccountId ? { accountId: expectedAccountId } : {}),
  });
  if (!expectedAccountId) {
    expect(recorded[0]!.accountId).toBeUndefined();
    expect(recorded[0]!.profileDir).toBeUndefined();
  }
  expect(recorded[0]!.argv).toContain('connect');
  expect(recorded[0]!.argv).toContain('--json');
  expect(recorded[0]!.argv).not.toContain('--target=opencode');
  expect(recorded[1]).toEqual({
    argv: ['server'],
    profile: expectedEnv,
    ...(expectedAccountId ? { accountId: expectedAccountId, profileDir: '/personal/chrome-profile' } : {}),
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

it('refuses a native connect report larger than its output limit instead of reading a truncated report', async () => {
  await writeFile(join(packageDir, 'dist', 'bin.js'), `
    process.stdout.write(JSON.stringify({ state: 'busy', terminal: false, pad: 'x'.repeat(70000) }) + '\\n');
    console.log(JSON.stringify({ state: 'connected', terminal: true, account: { providers: ['google'] } }));
  `);
  await expect(connectSignupBrowser({ ...options(), noHuman: true })).rejects.toThrow('Squire connect printed more than 64 KiB');
});

it('honors resolved profile across sequential and concurrent calls, rejects conflicting account pins, and preserves legacy and profile-pinned OpenCode configs byte-for-byte', async () => {
  const realSquireDir = fileURLToPath(new URL('../../node_modules/@trusty-squire/mcp', import.meta.url));
  const homeDir = join(directory, 'home');
  const xdgConfig = join(homeDir, '.config');
  const squireDir = join(homeDir, '.trusty-squire');
  const profilesDir = join(squireDir, 'profiles');
  const sessionsDir = join(xdgConfig, 'trusty-squire', 'sessions');
  const opencodeDir = join(xdgConfig, 'opencode');
  await mkdir(join(profilesDir, 'grunt'), { recursive: true, mode: 0o700 });
  await mkdir(join(profilesDir, 'testing'), { recursive: true, mode: 0o700 });
  await mkdir(join(squireDir, 'chrome-profile'), { recursive: true, mode: 0o700 });
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
  await mkdir(opencodeDir, { recursive: true, mode: 0o700 });

  // Local Squire API stub validating tokens and returning per-account credentials.
  const apiServer = createServer((req, res) => {
    const auth = req.headers.authorization ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (auth === 'Bearer tok_grunt') {
      res.end(JSON.stringify({ account_id: 'acc_grunt', registry_enabled: true, consent_operator_inbox_otp: true, revision: 1 }));
      return;
    }
    if (auth === 'Bearer tok_testing') {
      res.end(JSON.stringify({ account_id: 'acc_testing', registry_enabled: true, consent_operator_inbox_otp: true, revision: 1 }));
      return;
    }
    if (auth === 'Bearer tok_personal') {
      res.end(JSON.stringify({ account_id: 'acc_personal', registry_enabled: true, consent_operator_inbox_otp: true, revision: 1 }));
      return;
    }
    res.statusCode = 401;
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  await new Promise<void>(resolve => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiPort = (apiServer.address() as { port: number }).port;
  const apiBase = `http://127.0.0.1:${apiPort}`;

  // Minimal Squire RPC broker socket recording opened profile/accountId and optionally holding a designated URL mid-open.
  const rpcSocket = join(directory, 'rpc-broker.sock');
  const openedSessions: { url?: string; profile?: string; accountId?: string }[] = [];
  let heldOpenGate: { arrived: Promise<void>; release: () => void } | undefined;
  let notifyHeldArrived: (() => void) | undefined;
  let waitForHeldRelease: Promise<void> | undefined;
  let sessionSeq = 0;

  const armHeldOpen = () => {
    let release!: () => void;
    waitForHeldRelease = new Promise<void>(r => { release = r; });
    const arrived = new Promise<void>(r => { notifyHeldArrived = r; });
    heldOpenGate = { arrived, release };
    return heldOpenGate;
  };

  const rpcServer = createNetServer(socket => {
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as { id: string; method: string; params?: Record<string, unknown> };
        if (msg.method === 'connect') {
          socket.write(JSON.stringify({
            id: msg.id,
            result: {
              version: 1,
              clientId: 'client_1',
              capabilities: { rpcV1: true, multiSessionV1: true, clientSdkV1: true },
            },
          }) + '\n');
        } else if (msg.method === 'open') {
          const acc = msg.params?.account as { accountId?: string } | undefined;
          const serviceUrl = typeof msg.params?.serviceUrl === 'string' ? msg.params.serviceUrl : undefined;
          openedSessions.push({
            ...(serviceUrl ? { url: serviceUrl } : {}),
            ...(typeof msg.params?.profile === 'string' ? { profile: msg.params.profile } : {}),
            ...(acc?.accountId ? { accountId: acc.accountId } : {}),
          });
          const sid = `sess_${++sessionSeq}`;
          const reply = () => {
            socket.write(JSON.stringify({
              id: msg.id,
              result: { sessionId: sid, observation: { session_id: sid, url: serviceUrl ?? 'https://example.com', elements: [] } },
            }) + '\n');
          };
          if (serviceUrl === 'https://example.com/hold-testing' && waitForHeldRelease) {
            notifyHeldArrived?.();
            void waitForHeldRelease.then(reply);
          } else {
            reply();
          }
        } else if (msg.method === 'close') {
          socket.write(JSON.stringify({ id: msg.id, result: { closed: true } }) + '\n');
        }
      }
    });
  });
  await new Promise<void>(resolve => rpcServer.listen(rpcSocket, () => resolve()));

  // Minimal MCP socket recording the relay handshake identity (profile + accountId).
  const mcpSocket = join(directory, 'mcp-broker.sock');
  const relayHandshakes: string[] = [];
  const toolCallProfiles: (string | undefined)[] = [];
  const mcpServer = createNetServer(socket => {
    let firstLine = true;
    let connProfile: string | undefined;
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (firstLine) {
          firstLine = false;
          relayHandshakes.push(line);
          if (line.startsWith('\u0000trusty-squire-relay/1 ')) {
            const parsed = JSON.parse(line.slice('\u0000trusty-squire-relay/1 '.length)) as { profile?: string };
            connProfile = parsed.profile;
            if (parsed.profile) {
              socket.write(JSON.stringify({
                jsonrpc: '2.0',
                method: 'notifications/trusty-squire/relay_profile',
                params: { profile: parsed.profile },
              }) + '\n');
            }
          }
          continue;
        }
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as { id?: number | string; method?: string };
        if (frame.method === 'initialize') {
          socket.write(JSON.stringify({
            jsonrpc: '2.0',
            id: frame.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } },
          }) + '\n');
        } else if (frame.method === 'tools/call') {
          toolCallProfiles.push(connProfile);
          socket.write(JSON.stringify({
            jsonrpc: '2.0',
            id: frame.id,
            result: { content: [], structuredContent: { credentials: [] } },
          }) + '\n');
        }
      }
    });
  });
  await new Promise<void>(resolve => mcpServer.listen(mcpSocket, () => resolve()));

  try {
    // Bind `grunt` -> acc_grunt (with Google cookie marker so connect settles provisioned) and `testing` -> acc_testing.
    await writeFile(join(profilesDir, 'grunt', 'trusty-squire-broker-account.json'), JSON.stringify({ version: 1, accountId: 'acc_grunt' }));
    await writeFile(join(profilesDir, 'testing', 'trusty-squire-broker-account.json'), JSON.stringify({ version: 1, accountId: 'acc_testing' }));
    await mkdir(join(profilesDir, 'grunt', 'Default'), { recursive: true, mode: 0o700 });
    const Database = await loadBetterSqliteForTest(realSquireDir);
    const cookiesDb = new Database(join(profilesDir, 'grunt', 'Default', 'Cookies'));
    cookiesDb.exec(`
      CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER);
      INSERT INTO cookies VALUES ('.google.com', 'SID', 'live', X'', 99999999999999999);
    `);
    cookiesDb.close();

    for (const [id, token, identity] of [
      ['acc_grunt', 'tok_grunt', 'grunt setup'],
      ['acc_testing', 'tok_testing', 'testing agent'],
      ['acc_personal', 'tok_personal', 'opencode'],
    ] as const) {
      await writeFile(join(sessionsDir, `${id}.json`), JSON.stringify({
        account_id: id,
        agent_session_token: token,
        machine_token: `mt_${id}`,
        api_base_url: apiBase,
        registry_base_url: apiBase,
        agent_identity: identity,
        consent_skillify_telemetry: true,
        consent_operator_inbox_otp: true,
        paired_at: '2026-12-14T00:00:00.000Z',
        saved_at: '2026-12-14T00:00:00.000Z',
      }), { mode: 0o600 });
    }
    await writeFile(join(xdgConfig, 'trusty-squire', 'session.json'), await readFile(join(sessionsDir, 'acc_personal.json')), { mode: 0o600 });

    const opencodePath = join(opencodeDir, 'opencode.json');
    const legacyOpencode = '{\n  // user comment\n  "mcp": {\n    "trusty-squire": {\n      "type": "local",\n      "command": ["npx", "@trusty-squire/mcp", "server"]\n    }\n  }\n}\n';
    const profileOnlyOpencode = '{\n  "mcp": {\n    "squire": {\n      "type": "local",\n      "command": ["npx", "@trusty-squire/mcp", "server"],\n      "environment": {\n        "TRUSTY_SQUIRE_PROFILE": "personal"\n      }\n    }\n  }\n}\n';

    // Inherit personal TRUSTY_SQUIRE_ACCOUNT_ID in ambient process.env.
    vi.stubEnv('TRUSTY_SQUIRE_ACCOUNT_ID', 'acc_personal');

    for (const expectedOpencode of [legacyOpencode, profileOnlyOpencode]) {
      await writeFile(opencodePath, expectedOpencode, { mode: 0o600 });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        XDG_CONFIG_HOME: xdgConfig,
        TRUSTY_SQUIRE_PROFILES_DIR: profilesDir,
        TRUSTY_SQUIRE_API_BASE: apiBase,
        TRUSTY_SQUIRE_MCP_SOCKET: mcpSocket,
        TRUSTY_SQUIRE_ACCOUNT_ID: 'acc_personal',
      };
      delete env.TRUSTY_SQUIRE_BROKER_SOCKET;
      delete env.TRUSTY_SQUIRE_PROFILE;

      const conn = await connectSignupBrowser({
        directory,
        signal: new AbortController().signal,
        noHuman: true,
        options: { packagedDir: realSquireDir, bundled: false, autoUpdate: false, env },
      });
      expect(await readFile(opencodePath, 'utf8')).toBe(expectedOpencode);

      const vault = await conn.openVault!();
      try {
        await vault.call('list_credentials', { fields: 'summary' });
      } finally {
        await vault.close();
      }

      const browser = await conn.openSession({ url: 'https://example.com', socketPath: rpcSocket });
      await browser.close();

      // Reject conflicting account pins before touching the broker.
      const countBeforeConflict = openedSessions.length;
      await expect(conn.openSession({
        url: 'https://example.com',
        socketPath: rpcSocket,
        account: { accountId: 'acc_personal', agentSessionToken: 'tok_personal', apiBaseUrl: apiBase },
      })).rejects.toThrow(/bound to account acc_grunt, not acc_personal/);
      expect(openedSessions).toHaveLength(countBeforeConflict);
    }

    // Verify openSession used profile 'grunt' and account 'acc_grunt' (never acc_personal).
    expect(openedSessions).toEqual([
      { url: 'https://example.com', profile: 'grunt', accountId: 'acc_grunt' },
      { url: 'https://example.com', profile: 'grunt', accountId: 'acc_grunt' },
    ]);
    // Verify relay handshakes pinned profile 'grunt' with NO inherited accountId.
    const nonProbeHandshakes = relayHandshakes.filter(line => line.startsWith('\u0000trusty-squire-relay/1 ')).map(line =>
      JSON.parse(line.slice('\u0000trusty-squire-relay/1 '.length)) as { profile?: string; accountId?: string }
    );
    expect(nonProbeHandshakes.length).toBeGreaterThanOrEqual(2);
    for (const hs of nonProbeHandshakes) {
      expect(hs.profile).toBe('grunt');
      expect(hs.accountId).toBeUndefined();
    }

    // Concurrent isolation regression: hold a `testing` browser open request mid-flight while an existing
    // `grunt` connection (created from ambient process.env without options.env) opens its vault and a browser session.
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('XDG_CONFIG_HOME', xdgConfig);
    vi.stubEnv('TRUSTY_SQUIRE_PROFILES_DIR', profilesDir);
    vi.stubEnv('TRUSTY_SQUIRE_BROKER_SOCKET', rpcSocket);
    vi.stubEnv('TRUSTY_SQUIRE_MCP_SOCKET', mcpSocket);
    vi.stubEnv('TRUSTY_SQUIRE_PROFILE', '');
    vi.stubEnv('TRUSTY_SQUIRE_ACCOUNT_ID', 'acc_personal');

    const gruntAmbientConn = await connectSignupBrowser({
      directory,
      signal: new AbortController().signal,
      noHuman: true,
      options: { packagedDir: realSquireDir, bundled: false, autoUpdate: false },
    });
    const testingConn = await connectSignupBrowser({
      directory,
      signal: new AbortController().signal,
      noHuman: true,
      options: {
        packagedDir: realSquireDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          TRUSTY_SQUIRE_PROFILE: 'testing',
        },
      },
    });

    openedSessions.length = 0;
    toolCallProfiles.length = 0;
    const gate = armHeldOpen();
    const pendingTestingOpen = testingConn.openSession({ url: 'https://example.com/hold-testing' });
    await gate.arrived;

    // While `testing` openSession is actively held mid-flight, process.env must remain untouched
    // and `gruntAmbientConn` must still send both vault and browser requests as `grunt`.
    expect(process.env.TRUSTY_SQUIRE_PROFILE).toBe('');
    const concurrentVault = await gruntAmbientConn.openVault!();
    try {
      await concurrentVault.call('list_credentials', { fields: 'summary' });
    } finally {
      await concurrentVault.close();
    }
    expect(toolCallProfiles).toEqual(['grunt']);

    const concurrentGruntSession = await gruntAmbientConn.openSession({ url: 'https://example.com/concurrent-grunt' });
    await concurrentGruntSession.close();

    gate.release();
    const testingSession = await pendingTestingOpen;
    await testingSession.close();

    expect(openedSessions).toEqual([
      { url: 'https://example.com/hold-testing', profile: 'testing', accountId: 'acc_testing' },
      { url: 'https://example.com/concurrent-grunt', profile: 'grunt', accountId: 'acc_grunt' },
    ]);

    // Separate run: ambient process.env.TRUSTY_SQUIRE_PROFILE = 'testing', while options.env selects 'default'.
    vi.stubEnv('TRUSTY_SQUIRE_PROFILE', 'testing');
    const defaultOptConn = await connectSignupBrowser({
      directory,
      signal: new AbortController().signal,
      noHuman: true,
      options: {
        packagedDir: realSquireDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          HOME: homeDir,
          XDG_CONFIG_HOME: xdgConfig,
          TRUSTY_SQUIRE_PROFILES_DIR: profilesDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: rpcSocket,
          TRUSTY_SQUIRE_MCP_SOCKET: mcpSocket,
          TRUSTY_SQUIRE_PROFILE: 'default',
          TRUSTY_SQUIRE_ACCOUNT_ID: '',
        },
      },
    });
    openedSessions.length = 0;
    const defaultBrowser = await defaultOptConn.openSession({ url: 'https://example.com' });
    await defaultBrowser.close();
    expect(openedSessions).toEqual([{ url: 'https://example.com' }]);

    // Class-based caller-supplied transport in `default` mode preserves prototype methods and `#private` receiver.
    class CustomClassTransport {
      #secretTag = 'receiver-intact';
      #seenOptions: Array<Record<string, unknown> | undefined> = [];
      get lastOpenOptions(): Record<string, unknown> | undefined {
        return this.#seenOptions.at(-1);
      }
      async capabilities() {
        if (this.#secretTag !== 'receiver-intact') throw new Error('lost private receiver');
        return { rpcV1: true, multiSessionV1: true, clientSdkV1: true };
      }
      async openReplSession(
        url: string,
        _requestId?: string,
        _signal?: AbortSignal,
        _notifyUser?: (message: string) => void,
        replOpts?: Record<string, unknown>
      ) {
        if (this.#secretTag !== 'receiver-intact') throw new Error('lost private receiver');
        this.#seenOptions.push(replOpts);
        return { sessionId: 'class_sess_1', observation: { session_id: 'class_sess_1', url, elements: [] } };
      }
      async rpc() {
        return { rpcVersion: 1 as const, ok: true, receipt: {} };
      }
      async closeReplSession() {
        return { closed: true };
      }
      async close() {}
    }
    const customTransport = new CustomClassTransport();
    const classSession = await defaultOptConn.openSession({
      url: 'https://example.com/class-transport',
      transport: customTransport as unknown as NonNullable<Parameters<typeof defaultOptConn.openSession>[0]['transport']>,
    });
    await classSession.close();
    expect(customTransport.lastOpenOptions).toBeDefined();
    expect(customTransport.lastOpenOptions?.profile).toBeUndefined();

    // Frozen caller-supplied transports (both frozen class instance and frozen plain object) work in `default` mode.
    const frozenClassTransport = Object.freeze(new CustomClassTransport());
    const frozenClassSession = await defaultOptConn.openSession({
      url: 'https://example.com/frozen-class-transport',
      transport: frozenClassTransport as unknown as NonNullable<Parameters<typeof defaultOptConn.openSession>[0]['transport']>,
    });
    await frozenClassSession.close();
    expect(frozenClassTransport.lastOpenOptions).toBeDefined();
    expect(frozenClassTransport.lastOpenOptions?.profile).toBeUndefined();

    let frozenPlainOpenOpts: Record<string, unknown> | undefined;
    const frozenPlainTransport = Object.freeze({
      marker: 'frozen-plain',
      async capabilities(this: { marker: string }) {
        if (this.marker !== 'frozen-plain') throw new Error('lost frozen plain receiver');
        return { rpcV1: true, multiSessionV1: true, clientSdkV1: true };
      },
      async openReplSession(
        this: { marker: string },
        url: string,
        _requestId?: string,
        _signal?: AbortSignal,
        _notifyUser?: (message: string) => Promise<void>,
        replOpts?: Record<string, unknown>
      ) {
        if (this.marker !== 'frozen-plain') throw new Error('lost frozen plain receiver');
        frozenPlainOpenOpts = replOpts;
        return { sessionId: 'frozen_plain_1', observation: { session_id: 'frozen_plain_1', url, elements: [] } };
      },
      async rpc() {
        return { rpcVersion: 1 as const, ok: true, receipt: {} };
      },
      async closeReplSession() {
        return { closed: true };
      },
      async close() {},
    });
    const frozenPlainSession = await defaultOptConn.openSession({
      url: 'https://example.com/frozen-plain-transport',
      transport: frozenPlainTransport as unknown as NonNullable<Parameters<typeof defaultOptConn.openSession>[0]['transport']>,
    });
    await frozenPlainSession.close();
    expect(frozenPlainOpenOpts).toBeDefined();
    expect(frozenPlainOpenOpts?.profile).toBeUndefined();
  } finally {
    await new Promise<void>(resolve => mcpServer.close(() => resolve()));
    await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    await new Promise<void>(resolve => apiServer.close(() => resolve()));
  }
});

it('refuses a mismatched broker service marker with profile_mismatch before connecting or sending credentials, and starts an eligible on-demand broker with the connection environment', async () => {
  const realSquireDir = fileURLToPath(new URL('../../node_modules/@trusty-squire/mcp', import.meta.url));
  const apiServer = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.headers.authorization === 'Bearer tok_grunt') {
      res.end(JSON.stringify({ account_id: 'acc_grunt', registry_enabled: true, consent_operator_inbox_otp: true, revision: 1 }));
      return;
    }
    res.statusCode = 401;
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  await new Promise<void>(resolve => apiServer.listen(0, '127.0.0.1', () => resolve()));
  const apiBase = `http://127.0.0.1:${(apiServer.address() as { port: number }).port}`;

  // 1. Mismatched service marker fixture: foreign RPC socket must receive zero connections or credentials.
  const mismatchHome = join(directory, 'mismatch-home');
  const mismatchSquireDir = join(mismatchHome, '.trusty-squire');
  const mismatchChromeDir = join(mismatchSquireDir, 'chrome-profile');
  const mismatchProfilesDir = join(mismatchSquireDir, 'profiles');
  const mismatchSessionsDir = join(mismatchHome, '.config', 'trusty-squire', 'sessions');
  await mkdir(mismatchChromeDir, { recursive: true, mode: 0o700 });
  await mkdir(join(mismatchProfilesDir, 'grunt'), { recursive: true, mode: 0o700 });
  await mkdir(mismatchSessionsDir, { recursive: true, mode: 0o700 });
  await writeFile(join(mismatchProfilesDir, 'grunt', 'trusty-squire-broker-account.json'), JSON.stringify({ version: 1, accountId: 'acc_grunt' }));
  await writeFile(join(mismatchSessionsDir, 'acc_grunt.json'), JSON.stringify({
    account_id: 'acc_grunt',
    agent_session_token: 'tok_grunt',
    machine_token: 'mt_grunt',
    api_base_url: apiBase,
    registry_base_url: apiBase,
    agent_identity: 'grunt setup',
    paired_at: '2026-12-14T00:00:00.000Z',
    saved_at: '2026-12-14T00:00:00.000Z',
  }), { mode: 0o600 });

  const foreignRpcSocket = join(directory, 'foreign-rpc.sock');
  let foreignConnections = 0;
  const foreignFrames: string[] = [];
  const foreignServer = createNetServer(sock => {
    foreignConnections++;
    sock.setEncoding('utf8');
    sock.on('data', chunk => { foreignFrames.push(chunk); });
  });
  await new Promise<void>(resolve => foreignServer.listen(foreignRpcSocket, () => resolve()));

  // Write a valid marker format belonging to a different physical profile anchor.
  await writeFile(join(mismatchSquireDir, '.trusty-squire-broker-unit.json'), JSON.stringify({
    version: 1,
    socket: foreignRpcSocket,
    profile: { dev: 999_999, ino: 888_888, name: 'other-chrome-profile' },
    accountBinding: 'acc_foreign',
  }), { mode: 0o600 });

  // 2. Eligible on-demand startup fixture: cloned Squire dist with lightweight test broker in bin.js and isolated systemctl=exit 1 in options.env.PATH.
  const onDemandHome = join(directory, 'ondemand-home');
  const onDemandSquireDir = join(onDemandHome, '.trusty-squire');
  const onDemandChromeDir = join(onDemandSquireDir, 'chrome-profile');
  const onDemandProfilesDir = join(onDemandSquireDir, 'profiles');
  const onDemandSessionsDir = join(onDemandHome, '.config', 'trusty-squire', 'sessions');
  const onDemandPkgDir = join(directory, 'ondemand-pkg');
  const stubBinDir = join(directory, 'ondemand-stub-bin');
  const brokerPidFile = join(directory, 'ondemand-broker.pid');
  const brokerEnvFile = join(directory, 'ondemand-broker-env.json');
  await mkdir(onDemandChromeDir, { recursive: true, mode: 0o700 });
  await mkdir(join(onDemandProfilesDir, 'grunt', 'Default'), { recursive: true, mode: 0o700 });
  await mkdir(onDemandSessionsDir, { recursive: true, mode: 0o700 });
  await mkdir(stubBinDir, { recursive: true, mode: 0o700 });
  await writeFile(join(stubBinDir, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

  const Database = await loadBetterSqliteForTest(realSquireDir);
  const cookiesDb = new Database(join(onDemandProfilesDir, 'grunt', 'Default', 'Cookies'));
  cookiesDb.exec(`
    CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER);
    INSERT INTO cookies VALUES ('.google.com', 'SID', 'live', X'', 99999999999999999);
  `);
  cookiesDb.close();

  await writeFile(join(onDemandProfilesDir, 'grunt', 'trusty-squire-broker-account.json'), JSON.stringify({ version: 1, accountId: 'acc_grunt' }));
  await writeFile(join(onDemandSessionsDir, 'acc_grunt.json'), JSON.stringify({
    account_id: 'acc_grunt',
    agent_session_token: 'tok_grunt',
    machine_token: 'mt_grunt',
    api_base_url: apiBase,
    registry_base_url: apiBase,
    agent_identity: 'grunt setup',
    paired_at: '2026-12-14T00:00:00.000Z',
    saved_at: '2026-12-14T00:00:00.000Z',
  }), { mode: 0o600 });

  await mkdir(join(onDemandPkgDir, 'dist'), { recursive: true });
  await writeFile(join(onDemandPkgDir, 'package.json'), await readFile(join(realSquireDir, 'package.json')));
  const { cp, realpath, symlink, unlink } = await import('node:fs/promises');
  await symlink(join(await realpath(realSquireDir), '..', '..'), join(onDemandPkgDir, 'node_modules'));
  await cp(join(realSquireDir, 'dist'), join(onDemandPkgDir, 'dist'), { recursive: true });
  await writeFile(join(onDemandPkgDir, 'dist', 'bin.js'), `
    import { createServer as createNetServer } from 'node:net';
    import { mkdir, unlink, writeFile } from 'node:fs/promises';
    import { dirname } from 'node:path';
    import { defaultBrokerSocket } from './bot/broker/discovery.js';
    import { sharedMcpSocketPath } from './bot/broker/mcp-socket-path.js';

    if (process.argv[2] === 'connect') {
      console.log(JSON.stringify({ state: 'connected', terminal: true, account: { providers: ['google'] } }));
      process.exit(0);
    }
    if (process.argv[2] === 'broker') {
      const profileDir = process.env.TRUSTY_SQUIRE_PROFILE_DIR;
      const home = process.env.HOME;
      const wireSock = defaultBrokerSocket(profileDir);
      const mcpSock = sharedMcpSocketPath(home, profileDir);
      await mkdir(dirname(wireSock), { recursive: true, mode: 0o700 });
      await mkdir(dirname(mcpSock), { recursive: true, mode: 0o700 });
      await unlink(wireSock).catch(() => {});
      await unlink(mcpSock).catch(() => {});
      await writeFile(${JSON.stringify(brokerPidFile)}, String(process.pid));
      await writeFile(${JSON.stringify(brokerEnvFile)}, JSON.stringify({
        profile: process.env.TRUSTY_SQUIRE_PROFILE ?? null,
        accountId: process.env.TRUSTY_SQUIRE_ACCOUNT_ID ?? null,
        profileDir: process.env.TRUSTY_SQUIRE_PROFILE_DIR ?? null,
      }));

      const wire = createNetServer(sock => {
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', chunk => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.method === 'connect') {
              sock.write(JSON.stringify({ id: msg.id, result: { version: 1, clientId: 'od_1', capabilities: { rpcV1: true, multiSessionV1: true, clientSdkV1: true } } }) + '\\n');
            } else if (msg.method === 'open') {
              sock.write(JSON.stringify({ id: msg.id, result: { sessionId: 'od_sess', observation: { session_id: 'od_sess', url: msg.params?.serviceUrl, elements: [] } } }) + '\\n');
            } else if (msg.method === 'close') {
              sock.write(JSON.stringify({ id: msg.id, result: { closed: true } }) + '\\n');
            }
          }
        });
      });
      const mcp = createNetServer(sock => {
        let first = true;
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('data', chunk => {
          buf += chunk;
          let i;
          while ((i = buf.indexOf('\\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (first) {
              first = false;
              if (line.startsWith('\\u0000trusty-squire-relay/1 ')) {
                const parsed = JSON.parse(line.slice('\\u0000trusty-squire-relay/1 '.length));
                if (parsed.profile) {
                  sock.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/trusty-squire/relay_profile', params: { profile: parsed.profile } }) + '\\n');
                }
              }
              continue;
            }
          }
        });
      });
      await new Promise(r => wire.listen(wireSock, r));
      await new Promise(r => mcp.listen(mcpSock, r));
      const stop = async () => {
        await new Promise(r => mcp.close(r));
        await new Promise(r => wire.close(r));
        await unlink(wireSock).catch(() => {});
        await unlink(mcpSock).catch(() => {});
        process.exit(0);
      };
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      setInterval(() => {}, 60000);
    }
  `);

  let startedBrokerWireSocket: string | undefined;
  try {
    // Assert mismatched marker fails closed with profile_mismatch and zero connections to foreign socket.
    const mismatchErr = await connectSignupBrowser({
      directory,
      signal: new AbortController().signal,
      noHuman: true,
      options: {
        packagedDir: realSquireDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          HOME: mismatchHome,
          XDG_CONFIG_HOME: join(mismatchHome, '.config'),
          TRUSTY_SQUIRE_PROFILES_DIR: mismatchProfilesDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: foreignRpcSocket,
          TRUSTY_SQUIRE_PROFILE: 'grunt',
        },
      },
    }).then(
      () => undefined,
      (caught: unknown) => caught as Error & { code?: string }
    );
    expect(mismatchErr).toBeInstanceOf(Error);
    expect(mismatchErr?.code).toBe('profile_mismatch');
    expect(foreignConnections).toBe(0);
    expect(foreignFrames).toEqual([]);

    // Also test default profile (which skips verifyLiveBrokerCompatibility) calling openSession against mismatched marker:
    const defaultMismatchConn = await connectSignupBrowser({
      directory,
      signal: new AbortController().signal,
      noHuman: true,
      options: {
        packagedDir: realSquireDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          HOME: mismatchHome,
          XDG_CONFIG_HOME: join(mismatchHome, '.config'),
          TRUSTY_SQUIRE_PROFILES_DIR: mismatchProfilesDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: foreignRpcSocket,
          TRUSTY_SQUIRE_PROFILE: 'default',
        },
      },
    });
    const openMismatchErr = await defaultMismatchConn.openSession({ url: 'https://example.com/signup' }).then(
      () => undefined,
      (caught: unknown) => caught as Error & { code?: string }
    );
    expect(openMismatchErr).toBeInstanceOf(Error);
    expect(openMismatchErr?.code).toBe('profile_mismatch');
    expect(foreignConnections).toBe(0);
    expect(foreignFrames).toEqual([]);

    // Assert on-demand broker starts automatically using connection's isolated options.env (with stub systemctl in options.env.PATH).
    const discoveryMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'broker', 'discovery.js')).href) as {
      defaultBrokerSocket(dir: string): string;
    };
    startedBrokerWireSocket = discoveryMod.defaultBrokerSocket(onDemandChromeDir);
    const onDemandConn = await connectSignupBrowser({
      directory,
      signal: new AbortController().signal,
      noHuman: true,
      options: {
        packagedDir: onDemandPkgDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          PATH: `${stubBinDir}:${process.env.PATH ?? ''}`,
          HOME: onDemandHome,
          XDG_CONFIG_HOME: join(onDemandHome, '.config'),
          TRUSTY_SQUIRE_PROFILES_DIR: onDemandProfilesDir,
          TRUSTY_SQUIRE_BROKER_SOCKET: '',
          TRUSTY_SQUIRE_PROFILE: 'grunt',
          TRUSTY_SQUIRE_ACCOUNT_ID: 'acc_personal',
        },
      },
    });
    const onDemandSession = await onDemandConn.openSession({ url: 'https://example.com/on-demand' });
    await onDemandSession.close();
    const spawnedPid = Number((await readFile(brokerPidFile, 'utf8')).trim());
    expect(spawnedPid).toBeGreaterThan(0);
    const spawnedBrokerEnv = JSON.parse(await readFile(brokerEnvFile, 'utf8')) as {
      profile: string | null;
      accountId: string | null;
      profileDir: string | null;
    };
    expect(spawnedBrokerEnv.profile).toBe('grunt');
    expect(spawnedBrokerEnv.accountId).toBeNull();
    try { process.kill(spawnedPid, 'SIGTERM'); } catch {}
  } finally {
    const pid = await readFile(brokerPidFile, 'utf8').then(v => Number(v.trim()), () => 0);
    if (pid > 0) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
    if (startedBrokerWireSocket) {
      await unlink(startedBrokerWireSocket).catch(() => {});
      await rm(join(startedBrokerWireSocket, '..'), { recursive: true, force: true }).catch(() => {});
    }
    await new Promise<void>(resolve => foreignServer.close(() => resolve()));
    await new Promise<void>(resolve => apiServer.close(() => resolve()));
  }
});

it('preserves Squire profile_unbound code and message on explicit-socket vault calls instead of showing an empty vault', async () => {
  const realSquireDir = fileURLToPath(new URL('../../node_modules/@trusty-squire/mcp', import.meta.url));
  const unboundHome = join(directory, 'unbound-home');
  const unboundProfiles = join(unboundHome, '.trusty-squire', 'profiles');
  await mkdir(unboundProfiles, { recursive: true, mode: 0o700 });

  const mcpSocketMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'broker', 'mcp-socket.js')).href) as {
    listenSharedMcp(
      operator: unknown,
      path: string,
      makeGuard: (opts?: { profile?: string | null; accountId?: string }) => unknown
    ): Promise<{ close(): Promise<void> }>;
  };
  const sessionGuardMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'session-guard.js')).href) as {
    createSessionGuard(opts?: { profile?: string | null; accountId?: string; profilesRootDir?: string }): unknown;
  };

  const mcpSocket = join(directory, 'real-mcp.sock');
  const listener = await mcpSocketMod.listenSharedMcp(
    {},
    mcpSocket,
    opts => sessionGuardMod.createSessionGuard({ ...opts, profilesRootDir: unboundProfiles })
  );

  try {
    const squire = new BrowserSquire({
      directory,
      squireOptions: {
        packagedDir: realSquireDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          HOME: unboundHome,
          XDG_CONFIG_HOME: join(unboundHome, '.config'),
          TRUSTY_SQUIRE_PROFILES_DIR: unboundProfiles,
          TRUSTY_SQUIRE_BROKER_SOCKET: join(directory, 'absent-rpc.sock'),
          TRUSTY_SQUIRE_MCP_SOCKET: mcpSocket,
        },
      },
    });
    try {
      await squire.connect();
      const err = await squire.credentials.list().then(
        () => undefined,
        (caught: unknown) => caught as Error & { code?: string }
      );
      expect(err).toBeInstanceOf(Error);
      expect(err?.code).toBe('profile_unbound');
      expect(err?.message).toContain('Profile "grunt" has no connected Trusty Squire account');
      expect(setupFailureReason(err)).toBe('Squire unavailable');
    } finally {
      await squire.close();
    }
  } finally {
    await listener.close();
  }
});

it('surfaces a broker upgrade error before reporting connected when the running broker lacks the profile handshake', async () => {
  const realSquireDir = fileURLToPath(new URL('../../node_modules/@trusty-squire/mcp', import.meta.url));
  const legacyMcpSocket = join(directory, 'legacy-mcp.sock');
  const legacyMcpServer = createNetServer(socket => {
    let firstLine = true;
    let buf = '';
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (firstLine) {
          firstLine = false;
          // Legacy 1.4.0 broker treats the first line as a plain agentId and emits no relay_profile ack.
          continue;
        }
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as { id?: number | string; method?: string };
        if (frame.method === 'initialize') {
          socket.write(JSON.stringify({
            jsonrpc: '2.0',
            id: frame.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'legacy', version: '1.4.0' } },
          }) + '\n');
        }
      }
    });
  });
  await new Promise<void>(resolve => legacyMcpServer.listen(legacyMcpSocket, () => resolve()));

  try {
    const squire = new BrowserSquire({
      directory,
      squireOptions: {
        packagedDir: realSquireDir,
        bundled: false,
        autoUpdate: false,
        env: {
          ...process.env,
          HOME: join(directory, 'home'),
          TRUSTY_SQUIRE_BROKER_SOCKET: join(directory, 'absent-rpc.sock'),
          TRUSTY_SQUIRE_MCP_SOCKET: legacyMcpSocket,
        },
      },
    });
    try {
      const err = await squire.connect().then(() => undefined, (caught: unknown) => caught as Error);
      expect(err).toBeInstanceOf(Error);
      expect(err?.message).toContain('does not support TRUSTY_SQUIRE_PROFILE=grunt');
      expect(err?.message).toContain(SQUIRE_UPDATE_COMMAND);
      expect(err?.message).not.toContain('[redacted]');
      expect(SQUIRE_CONNECT_COMMAND).toContain('@trusty-squire/mcp@1.4.1-rc.9');
    } finally {
      await squire.close();
    }

    // Regression: when a maintenance process holds the profile operation lock with `broker` as an argument
    // while a different process owns the legacy sockets, SQUIRE_UPDATE_COMMAND must never signal the maintenance process.
    if (process.platform === 'linux') {
      await loadBetterSqliteForTest(realSquireDir);
      const execFileAsync = promisify(execFile);
      const profileMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'profile.js')).href) as {
        ensureProfileDeviceAnchor(dir: string): void;
        profileOperationLockPath(dir: string): string;
      };
      const discoveryMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'broker', 'discovery.js')).href) as {
        defaultBrokerSocket(dir: string): string;
        liveUnixSocket(path: string): Promise<boolean>;
      };
      const mcpSocketPathMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'broker', 'mcp-socket-path.js')).href) as {
        sharedMcpSocketPath(home: string, dir: string): string;
      };
      const onDemandMod = await import(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'broker', 'on-demand.js')).href) as {
        liveBrokerPidHoldingProfile(dir: string): number | null;
      };

      const maintHome = join(directory, 'maint-home');
      const maintSquireDir = join(maintHome, '.trusty-squire');
      const maintChromeDir = join(maintSquireDir, 'chrome-profile');
      const stubBin = join(directory, 'maint-stub-bin');
      const stagedBin = join(directory, 'maint-staged', 'node_modules', '.bin');
      const stagedPkg = join(directory, 'maint-staged', 'node_modules', '@trusty-squire', 'mcp');
      await mkdir(maintChromeDir, { recursive: true, mode: 0o700 });
      await mkdir(stubBin, { recursive: true, mode: 0o700 });
      await mkdir(stagedBin, { recursive: true });
      await mkdir(join(stagedPkg, 'dist'), { recursive: true });
      await chmod(maintHome, 0o700);
      await chmod(maintSquireDir, 0o700);
      await chmod(maintChromeDir, 0o700);
      await writeFile(join(stubBin, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      await symlink(join(await realpath(realSquireDir), '..', '..'), join(stagedPkg, 'node_modules'));
      await writeFile(join(stagedPkg, 'package.json'), await readFile(join(realSquireDir, 'package.json')));
      await cp(join(realSquireDir, 'dist'), join(stagedPkg, 'dist'), { recursive: true });
      await writeFile(
        join(stagedPkg, 'dist', 'install', 'broker-service.js'),
        'export async function installBrokerService() { throw new Error("REACHED_INSTALL_BROKER_SERVICE"); }\n'
      );

      profileMod.ensureProfileDeviceAnchor(maintChromeDir);
      const lockPath = profileMod.profileOperationLockPath(maintChromeDir);
      const wireSock = discoveryMod.defaultBrokerSocket(maintChromeDir);
      const mcpSock = mcpSocketPathMod.sharedMcpSocketPath(maintHome, maintChromeDir);
      const maintReady = join(directory, 'maint-ready.txt');
      const maintSignaled = join(directory, 'maint-signaled.txt');
      const maintScript = join(directory, 'maint-holder.mjs');
      const sockScript = join(directory, 'other-sockets.mjs');

      await writeFile(maintScript, [
        'import { writeFileSync } from "node:fs";',
        `const sqliteMod = await import(${JSON.stringify(pathToFileURL(join(realSquireDir, 'dist', 'bot', 'sqlite-native.js')).href)});`,
        'const Db = sqliteMod.loadBetterSqlite3();',
        `const db = new Db(${JSON.stringify(lockPath)});`,
        'db.exec("BEGIN EXCLUSIVE");',
        `process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(maintSignaled)}, "SIGTERM"); process.exit(77); });`,
        `writeFileSync(${JSON.stringify(maintReady)}, String(process.pid));`,
        'setInterval(() => {}, 60000);',
      ].join('\n'));

      await writeFile(sockScript, [
        'import { createServer } from "node:net";',
        'import { mkdirSync, unlinkSync } from "node:fs";',
        'import { dirname } from "node:path";',
        `const ws = ${JSON.stringify(wireSock)};`,
        `const ms = ${JSON.stringify(mcpSock)};`,
        'mkdirSync(dirname(ws), { recursive: true, mode: 0o700 });',
        'mkdirSync(dirname(ms), { recursive: true, mode: 0o700 });',
        'try { unlinkSync(ws); } catch {}',
        'try { unlinkSync(ms); } catch {}',
        'const s1 = createServer(s => { s.on("error", () => {}); });',
        'const s2 = createServer(s => { s.on("error", () => {}); s.setEncoding("utf8"); let b = ""; s.on("data", c => { b += c; let i; while ((i = b.indexOf("\\n")) >= 0) { const ln = b.slice(0, i); b = b.slice(i + 1); try { const m = JSON.parse(ln); if (m.method === "initialize") s.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "legacy", version: "1.4.0" } } }) + "\\n"); } catch {} } }); });',
        'await new Promise(r => s1.listen(ws, r));',
        'await new Promise(r => s2.listen(ms, r));',
        'setInterval(() => {}, 60000);',
      ].join('\n'));

      const maintProc = spawn(process.execPath, [maintScript, 'broker'], {
        stdio: 'ignore',
        env: { ...process.env, HOME: maintHome },
      });
      const otherSockProc = spawn(process.execPath, [sockScript], {
        stdio: 'ignore',
        env: { ...process.env, HOME: maintHome },
      });
      try {
        for (let i = 0; i < 50; i++) {
          const ready = await readFile(maintReady, 'utf8').then(() => true, () => false);
          if (ready && (await discoveryMod.liveUnixSocket(wireSock)) && (await discoveryMod.liveUnixSocket(mcpSock))) break;
          await new Promise(r => setTimeout(r, 50));
        }
        expect(onDemandMod.liveBrokerPidHoldingProfile(maintChromeDir)).toBe(maintProc.pid);

        const inlineBody = SQUIRE_UPDATE_COMMAND.slice(
          SQUIRE_UPDATE_COMMAND.indexOf("node --input-type=module -e '") + "node --input-type=module -e '".length,
          SQUIRE_UPDATE_COMMAND.lastIndexOf("'")
        );
        const runErr = await execFileAsync(process.execPath, ['--input-type=module', '-e', inlineBody], {
          cwd: directory,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${stubBin}:${stagedBin}:${process.env.PATH ?? ''}`,
            HOME: maintHome,
          },
        }).then(() => undefined, (caught: unknown) => caught as { stderr?: string });
        expect(String(runErr?.stderr ?? '')).toContain('REACHED_INSTALL_BROKER_SERVICE');
        expect(maintProc.exitCode).toBeNull();
        expect(otherSockProc.exitCode).toBeNull();
        expect(await readFile(maintSignaled, 'utf8').catch(() => null)).toBeNull();

        // Missing `lsof` must be detected and surface actionable install / manual restart guidance without mentioning service-manager logs.
        const noLsofBin = join(directory, 'no-lsof-bin');
        await mkdir(noLsofBin, { recursive: true, mode: 0o700 });
        await symlink(process.execPath, join(noLsofBin, 'node'));
        const noLsofErr = await execFileAsync(process.execPath, ['--input-type=module', '-e', inlineBody], {
          cwd: directory,
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${stubBin}:${noLsofBin}:${stagedBin}`,
            HOME: maintHome,
          },
        }).then(() => undefined, (caught: unknown) => caught as { stderr?: string });
        const noLsofStderr = String(noLsofErr?.stderr ?? '');
        expect(noLsofStderr).toContain('lsof is unavailable');
        expect(noLsofStderr).toContain('lsof');
        expect(noLsofStderr).not.toContain('kill -TERM');
        expect(noLsofStderr).not.toContain('inspect service drop-ins or manager logs');

        // Two legacy 1.4.0 brokers running with `lsof` unavailable:
        // Broker 1 serves maintHome on its default sockets, while Broker 2 owns the configured sockets.
        // Missing-lsof fallback must NEVER print `kill -TERM <Broker1.pid>`, and must only print a PID-specific
        // `kill -TERM` when that PID owns both the target profile and the configured sockets.
        const twoBrokerPkg = join(directory, 'two-broker-pkg', 'node_modules', '@trusty-squire', 'mcp');
        const b1Wire = join(directory, 'b1-wire.sock');
        const b1Mcp = join(directory, 'b1-mcp.sock');
        const b2Wire = join(directory, 'b2-wire.sock');
        const b2Mcp = join(directory, 'b2-mcp.sock');
        await mkdir(join(twoBrokerPkg, 'dist'), { recursive: true });
        await writeFile(join(twoBrokerPkg, 'package.json'), JSON.stringify({ name: '@trusty-squire/mcp', version: '1.4.0', type: 'module' }));
        await writeFile(join(twoBrokerPkg, 'dist', 'bin.js'), [
          'import { createServer } from "node:net";',
          'const ws = process.env.TEST_WIRE_SOCK;',
          'const ms = process.env.TEST_MCP_SOCK;',
          'const s1 = createServer(s => { s.on("error", () => {}); });',
          'const s2 = createServer(s => { s.on("error", () => {}); s.setEncoding("utf8"); let b = ""; s.on("data", c => { b += c; let i; while ((i = b.indexOf("\\n")) >= 0) { const ln = b.slice(0, i); b = b.slice(i + 1); try { const m = JSON.parse(ln); if (m.method === "initialize") s.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "trusty-squire", version: "1.4.0" } } }) + "\\n"); } catch {} } }); });',
          'await new Promise(r => s1.listen(ws, r));',
          'await new Promise(r => s2.listen(ms, r));',
          'setInterval(() => {}, 60000);',
        ].join('\n'));
        const broker1 = spawn(process.execPath, [join(twoBrokerPkg, 'dist', 'bin.js'), 'broker'], {
          stdio: 'ignore',
          env: { ...process.env, HOME: maintHome, TEST_WIRE_SOCK: b1Wire, TEST_MCP_SOCK: b1Mcp },
        });
        const broker2SameHome = spawn(process.execPath, [join(twoBrokerPkg, 'dist', 'bin.js'), 'broker'], {
          stdio: 'ignore',
          env: { ...process.env, HOME: maintHome, TEST_WIRE_SOCK: b2Wire, TEST_MCP_SOCK: b2Mcp },
        });
        try {
          for (let i = 0; i < 50; i++) {
            if ((await discoveryMod.liveUnixSocket(b1Wire)) && (await discoveryMod.liveUnixSocket(b1Mcp)) && (await discoveryMod.liveUnixSocket(b2Wire)) && (await discoveryMod.liveUnixSocket(b2Mcp))) break;
            await new Promise(r => setTimeout(r, 50));
          }
          const twoSameErr = await execFileAsync(process.execPath, ['--input-type=module', '-e', inlineBody], {
            cwd: directory,
            encoding: 'utf8',
            env: {
              ...process.env,
              PATH: `${stubBin}:${noLsofBin}:${stagedBin}`,
              HOME: maintHome,
              TRUSTY_SQUIRE_BROKER_SOCKET: b2Wire,
              TRUSTY_SQUIRE_MCP_SOCKET: b2Mcp,
            },
          }).then(() => undefined, (caught: unknown) => caught as { stderr?: string });
          const twoSameStderr = String(twoSameErr?.stderr ?? '');
          expect(broker1.exitCode).toBeNull();
          expect(broker2SameHome.exitCode).toBeNull();
          expect(twoSameStderr).toContain('lsof is unavailable');
          expect(twoSameStderr).not.toContain(`kill -TERM ${broker1.pid}`);
          expect(twoSameStderr).toContain(`kill -TERM ${broker2SameHome.pid}`);

          // Switching both configured socket symlinks from broker1 to broker2SameHome during the command's wait
          // must recheck socket owners + birth identity right before printing and fall back to installation guidance alone.
          const linkWire = join(directory, 'cfg-wire-link.sock');
          const linkMcp = join(directory, 'cfg-mcp-link.sock');
          const tmpLinkWire = join(directory, 'cfg-wire-link.tmp.sock');
          const tmpLinkMcp = join(directory, 'cfg-mcp-link.tmp.sock');
          await symlink(b1Wire, linkWire);
          await symlink(b1Mcp, linkMcp);
          try {
            const switchTimer = setTimeout(() => {
              void (async () => {
                await symlink(b2Wire, tmpLinkWire);
                await symlink(b2Mcp, tmpLinkMcp);
                await rename(tmpLinkWire, linkWire);
                await rename(tmpLinkMcp, linkMcp);
              })();
            }, 600);
            const switchedErr = await execFileAsync(process.execPath, ['--input-type=module', '-e', inlineBody], {
              cwd: directory,
              encoding: 'utf8',
              env: {
                ...process.env,
                PATH: `${stubBin}:${noLsofBin}:${stagedBin}`,
                HOME: maintHome,
                TRUSTY_SQUIRE_BROKER_SOCKET: linkWire,
                TRUSTY_SQUIRE_MCP_SOCKET: linkMcp,
              },
            }).then(() => undefined, (caught: unknown) => caught as { stderr?: string }).finally(() => clearTimeout(switchTimer));
            const switchedStderr = String(switchedErr?.stderr ?? '');
            expect(broker1.exitCode).toBeNull();
            expect(broker2SameHome.exitCode).toBeNull();
            expect(switchedStderr).toContain('lsof is unavailable');
            expect(switchedStderr).toContain('Install lsof');
            expect(switchedStderr).not.toContain('kill -TERM');
          } finally {
            await unlink(linkWire).catch(() => {});
            await unlink(linkMcp).catch(() => {});
            await unlink(tmpLinkWire).catch(() => {});
            await unlink(tmpLinkMcp).catch(() => {});
          }
        } finally {
          broker1.kill('SIGKILL');
          broker2SameHome.kill('SIGKILL');
          await unlink(b1Wire).catch(() => {});
          await unlink(b1Mcp).catch(() => {});
          await unlink(b2Wire).catch(() => {});
          await unlink(b2Mcp).catch(() => {});
        }

        // Simulated macOS (`process.platform === "darwin"`) must never signal a 1.4.0 broker serving another profile through configured sockets.
        const foreignHome = join(directory, 'mac-foreign-home');
        const foreignChromeDir = join(foreignHome, '.trusty-squire', 'chrome-profile');
        const foreignPkg = join(directory, 'mac-foreign-pkg', 'node_modules', '@trusty-squire', 'mcp');
        const foreignWire = join(directory, 'mac-foreign-wire.sock');
        const foreignMcp = join(directory, 'mac-foreign-mcp.sock');
        const foreignSig = join(directory, 'mac-foreign-sig.txt');
        const darwinPreload = join(directory, 'mock-darwin.mjs');
        await mkdir(foreignChromeDir, { recursive: true, mode: 0o700 });
        await chmod(foreignHome, 0o700);
        await chmod(join(foreignHome, '.trusty-squire'), 0o700);
        await chmod(foreignChromeDir, 0o700);
        await mkdir(join(foreignPkg, 'dist'), { recursive: true });
        await writeFile(darwinPreload, 'Object.defineProperty(process, "platform", { value: "darwin", configurable: true });\n');
        await writeFile(join(foreignPkg, 'package.json'), JSON.stringify({ name: '@trusty-squire/mcp', version: '1.4.0', type: 'module' }));
        await writeFile(join(foreignPkg, 'dist', 'bin.js'), [
          'import { createServer } from "node:net";',
          'import { writeFileSync } from "node:fs";',
          `process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(foreignSig)}, "SIGTERM"); process.exit(66); });`,
          'const s1 = createServer(s => { s.on("error", () => {}); });',
          'const s2 = createServer(s => { s.on("error", () => {}); s.setEncoding("utf8"); let b = ""; s.on("data", c => { b += c; let i; while ((i = b.indexOf("\\n")) >= 0) { const ln = b.slice(0, i); b = b.slice(i + 1); try { const m = JSON.parse(ln); if (m.method === "initialize") s.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "trusty-squire", version: "1.4.0" } } }) + "\\n"); } catch {} } }); });',
          `await new Promise(r => s1.listen(${JSON.stringify(foreignWire)}, r));`,
          `await new Promise(r => s2.listen(${JSON.stringify(foreignMcp)}, r));`,
          'setInterval(() => {}, 60000);',
        ].join('\n'));
        const macForeignProc = spawn(process.execPath, [join(foreignPkg, 'dist', 'bin.js'), 'broker'], {
          stdio: 'ignore',
          env: { ...process.env, HOME: foreignHome },
        });
        try {
          for (let i = 0; i < 50; i++) {
            if ((await discoveryMod.liveUnixSocket(foreignWire)) && (await discoveryMod.liveUnixSocket(foreignMcp))) break;
            await new Promise(r => setTimeout(r, 50));
          }
          const macErr = await execFileAsync(
            process.execPath,
            ['--import', pathToFileURL(darwinPreload).href, '--input-type=module', '-e', inlineBody],
            {
              cwd: directory,
              encoding: 'utf8',
              env: {
                ...process.env,
                PATH: `${stubBin}:${stagedBin}:${process.env.PATH ?? ''}`,
                HOME: maintHome,
                TRUSTY_SQUIRE_BROKER_SOCKET: foreignWire,
                TRUSTY_SQUIRE_MCP_SOCKET: foreignMcp,
              },
            }
          ).then(() => undefined, (caught: unknown) => caught as { stderr?: string });
          const macStderr = String(macErr?.stderr ?? '');
          expect(macForeignProc.exitCode).toBeNull();
          expect(await readFile(foreignSig, 'utf8').catch(() => null)).toBeNull();
          expect(macStderr).toContain('Refusing to signal Trusty Squire v1.4.0 broker');
          expect(macStderr).toContain('kill -TERM');
        } finally {
          macForeignProc.kill('SIGKILL');
          await unlink(foreignWire).catch(() => {});
          await unlink(foreignMcp).catch(() => {});
        }
      } finally {
        maintProc.kill('SIGKILL');
        otherSockProc.kill('SIGKILL');
        await unlink(wireSock).catch(() => {});
        await unlink(mcpSock).catch(() => {});
        await rm(join(wireSock, '..'), { recursive: true, force: true }).catch(() => {});
      }
    }
  } finally {
    await new Promise<void>(resolve => legacyMcpServer.close(() => resolve()));
  }
}, 30_000);
