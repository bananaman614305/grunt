import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import { gruntEnv } from '../brand.js';
import { safePublicHttpsOrigin } from '../registry.js';
import { asRecord } from './plain-object.js';
import { quotaRetryAfter, quotaSeconds } from './quota-timing.js';
import type { CapacityScopeKey } from './routing-history.js';

// This identity covers only the exact credential, endpoint and model that were used.
// It makes no claim that a provider groups different keys or models together.
export function configuredQuotaKey(directory: string, source: string, endpoint: string,
  model: string, token: string, env: NodeJS.ProcessEnv = process.env): CapacityScopeKey | undefined {
  if (!model.trim() || !token.trim()) return;
  const url = new URL(endpoint);
  if (!safePublicHttpsOrigin(url.origin) || url.username || url.password || url.search || url.hash) return;
  // Carry the original route digest for local processes still using the v1 ledger.
  const legacy = createHmac('sha256', token)
    .update(JSON.stringify(['grunt-provider-capacity-v1', resolve(directory), source, url.href, model]))
    .digest('hex');
  if (gruntEnv('SHARED_QUOTA_ALIASES', env) !== '1') return `account:${legacy}`;
  const digest = createHmac('sha256', token)
    .update(JSON.stringify(['grunt-provider-allowance-v1', resolve(directory), url.href, model]))
    .digest('hex');
  return `allowance:${digest}:${legacy}`;
}

const numeric = /^\d+(?:\.\d+)?$/;
const httpDate = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
const credentialScopes = new Set(['account', 'api_key', 'api-key', 'credential', 'key', 'model']);

export function sharedQuotaRetryAt(headers: Headers, body: Record<string, unknown>, now: number): number | undefined {
  const detail = asRecord(body.error);
  const scopes = [
    headers.get('ratelimit-scope'), headers.get('x-ratelimit-scope'), headers.get('x-quota-scope'),
    body.quota_scope, body.rate_limit_scope, body.scope,
    detail?.quota_scope, detail?.rate_limit_scope, detail?.scope
  ];
  // An explicit scope outside the configured credential or model cannot be verified locally.
  if (scopes.some(scope => scope != null && (typeof scope !== 'string' || !credentialScopes.has(scope.trim().toLowerCase())))) return;

  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const positive = numeric.test(retryAfter) && Number(retryAfter) > 0
      || httpDate.test(retryAfter) && Date.parse(retryAfter) > now
      && new Date(retryAfter).toUTCString() === retryAfter;
    const delay = positive ? quotaRetryAfter(retryAfter, now) : undefined;
    return delay === undefined ? undefined : now + delay * 1000;
  }
  const retryMs = headers.get('retry-after-ms');
  if (retryMs !== null && /^\d+$/.test(retryMs) && Number(retryMs) > 0) {
    const delay = quotaSeconds(Number(retryMs) / 1000);
    if (delay !== undefined) return now + delay * 1000;
  }
}
