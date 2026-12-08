import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configRoot } from '../brand.js';

export const GRUNT_SIGNUP_SESSION_FILE = 'signup-session.json';

// Pi's standalone audit needs only the saved agent bearer and its API origin.
// The signup SDK accepts both the current and legacy on-disk field names.
export async function readSquireJevProxy() {
  try {
    const session: unknown = JSON.parse(await readFile(join(configRoot(), GRUNT_SIGNUP_SESSION_FILE), 'utf8'));
    if (!session || typeof session !== 'object') return undefined;
    const fields = session as Record<string, unknown>;
    const token = typeof fields.agentSessionToken === 'string' ? fields.agentSessionToken : fields.agent_session_token;
    const apiBaseUrl = typeof fields.apiBaseUrl === 'string' ? fields.apiBaseUrl : fields.api_base_url;
    if (typeof token !== 'string' || !token.startsWith('mcp_session_') || typeof apiBaseUrl !== 'string') return undefined;
    const endpoint = new URL(`${apiBaseUrl.trim().replace(/\/+$/, '')}/v1/decide`);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return undefined;
    return { endpoint: endpoint.href, token };
  } catch {
    return undefined;
  }
}
