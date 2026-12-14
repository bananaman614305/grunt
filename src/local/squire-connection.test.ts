import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer as createNetServer } from 'node:net';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@trusty-squire/mcp', version: '1.4.1-rc.8', type: 'module' }));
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

it('honors resolved profile over inherited TRUSTY_SQUIRE_ACCOUNT_ID and ambient TRUSTY_SQUIRE_PROFILE, rejects conflicting account pins, and preserves legacy and profile-pinned OpenCode configs byte-for-byte', async () => {
  const realSquireDir = fileURLToPath(new URL('../../node_modules/@trusty-squire/mcp', import.meta.url));
  const realSquireEntry = join(realSquireDir, 'dist', 'server.js');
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

  // Minimal Squire RPC broker socket recording the opened profile and accountId for each openSession call.
  const rpcSocket = join(directory, 'rpc-broker.sock');
  const openedSessions: { profile?: string; accountId?: string }[] = [];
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
          openedSessions.push({
            ...(typeof msg.params?.profile === 'string' ? { profile: msg.params.profile } : {}),
            ...(acc?.accountId ? { accountId: acc.accountId } : {}),
          });
          socket.write(JSON.stringify({
            id: msg.id,
            result: { sessionId: 'sess_1', observation: { session_id: 'sess_1', url: 'https://example.com', elements: [] } },
          }) + '\n');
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
  const mcpServer = createNetServer(socket => {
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
          relayHandshakes.push(line);
          if (line.startsWith('\u0000trusty-squire-relay/1 ')) {
            const parsed = JSON.parse(line.slice('\u0000trusty-squire-relay/1 '.length)) as { profile?: string };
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
    await mkdir(join(profilesDir, 'grunt', 'Default'), { recursive: true, mode: 0o700 });
    const Database = createRequire(realSquireEntry)('better-sqlite3') as new (path: string) => {
      exec(sql: string): void;
      close(): void;
    };
    const cookiesDb = new Database(join(profilesDir, 'grunt', 'Default', 'Cookies'));
    cookiesDb.exec(`
      CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER);
      INSERT INTO cookies VALUES ('.google.com', 'SID', 'live', X'', 99999999999999999);
    `);
    cookiesDb.close();

    await writeFile(join(sessionsDir, 'acc_grunt.json'), JSON.stringify({
      account_id: 'acc_grunt',
      agent_session_token: 'tok_grunt',
      machine_token: 'mt_grunt',
      api_base_url: apiBase,
      registry_base_url: apiBase,
      agent_identity: 'grunt setup',
      consent_skillify_telemetry: true,
      consent_operator_inbox_otp: true,
      paired_at: '2026-12-14T00:00:00.000Z',
      saved_at: '2026-12-14T00:00:00.000Z',
    }), { mode: 0o600 });
    await writeFile(join(sessionsDir, 'acc_personal.json'), JSON.stringify({
      account_id: 'acc_personal',
      agent_session_token: 'tok_personal',
      machine_token: 'mt_personal',
      api_base_url: apiBase,
      registry_base_url: apiBase,
      agent_identity: 'opencode',
      consent_skillify_telemetry: true,
      consent_operator_inbox_otp: true,
      paired_at: '2026-12-14T00:00:00.000Z',
      saved_at: '2026-12-14T00:00:00.000Z',
    }), { mode: 0o600 });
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
      { profile: 'grunt', accountId: 'acc_grunt' },
      { profile: 'grunt', accountId: 'acc_grunt' },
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
    expect(openedSessions).toEqual([{}]);
  } finally {
    await new Promise<void>(resolve => mcpServer.close(() => resolve()));
    await new Promise<void>(resolve => rpcServer.close(() => resolve()));
    await new Promise<void>(resolve => apiServer.close(() => resolve()));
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
      await expect(squire.connect()).rejects.toThrow(/does not support TRUSTY_SQUIRE_PROFILE=grunt.*@trusty-squire\/mcp@1\.4\.1-rc\.8 connect --profile-name=grunt/);
    } finally {
      await squire.close();
    }
  } finally {
    await new Promise<void>(resolve => legacyMcpServer.close(() => resolve()));
  }
});
