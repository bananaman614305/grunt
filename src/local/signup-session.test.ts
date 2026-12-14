import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GRUNT_SIGNUP_SESSION_FILE, readSquireJevProxy } from './signup-session.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-signup-session-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const current = { agentSessionToken: 'mcp_session_current', apiBaseUrl: 'https://api.example.test/' };
const legacy = { agent_session_token: 'mcp_session_legacy', api_base_url: 'https://api.example.test' };

it.each([
  ['current', current, 'mcp_session_current'],
  ['legacy', legacy, 'mcp_session_legacy']
])('reads the %s saved field names from an owner-only file', async (_label, session, token) => {
  await writeFile(join(directory, GRUNT_SIGNUP_SESSION_FILE), JSON.stringify(session), { mode: 0o600 });
  await expect(readSquireJevProxy()).resolves.toEqual({ endpoint: 'https://api.example.test/v1/decide', token });
});

it.skipIf(process.platform === 'win32')('ignores a group-readable session file', async () => {
  const path = join(directory, GRUNT_SIGNUP_SESSION_FILE);
  await writeFile(path, JSON.stringify(current), { mode: 0o600 });
  await chmod(path, 0o640);
  await expect(readSquireJevProxy()).resolves.toBeUndefined();
});

it.skipIf(process.platform === 'win32')('ignores a symlinked session file', async () => {
  const target = join(directory, 'elsewhere.json');
  await writeFile(target, JSON.stringify(current), { mode: 0o600 });
  await symlink(target, join(directory, GRUNT_SIGNUP_SESSION_FILE));
  await expect(readSquireJevProxy()).resolves.toBeUndefined();
});
