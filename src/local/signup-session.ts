import { join } from 'node:path';
import { configRoot } from '../brand.js';
import { readPrivateJson } from './private-read.js';

export const GRUNT_SIGNUP_SESSION_FILE = 'signup-session.json';

// Pi's standalone audit needs only the saved agent bearer and its API origin,
// stored under either the current or the legacy field names.
export async function readSquireJevProxy() {
  try {
    const session = await readPrivateJson(join(configRoot(), GRUNT_SIGNUP_SESSION_FILE), { mode: 0, mask: 0o077, maxBytes: 64 * 1024 });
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
