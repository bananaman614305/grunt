import { gruntEnv } from '../brand.js';
import { readDataSharingConsent } from './data-sharing.js';
import { Cloudflare, CLOUDFLARE_GEMMA, isCloudflareAccountId, writeCloudflareGrant } from './cloudflare.js';
import { readVaultGrant } from './vault.js';
import type { DirectVaultGrant } from './vault.js';

// Grunt's Squire client sees only the local Grunt vault, so the Cloudflare API
// token comes from there (`usegrunt vault set cloudflare`, or GRUNT_VAULT_CLOUDFLARE_KEY).
async function getJson(key: DirectVaultGrant, path: string, fetcher: typeof fetch, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await fetcher(`${key.base_url.replace(/\/$/, '')}${path}`, {
      headers: { Authorization: `Bearer ${key.token}` }, signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)])
    });
    if (response.status !== 200) { await response.body?.cancel(); return undefined; }
    return await response.json() as Record<string, unknown>;
  } catch { signal?.throwIfAborted(); return undefined; }
}

// A token scoped only to Workers AI lists no accounts, so GRUNT_CLOUDFLARE_ACCOUNT_ID names it.
async function accountIds(key: DirectVaultGrant, env: NodeJS.ProcessEnv, fetcher: typeof fetch, signal?: AbortSignal) {
  const configured = gruntEnv('CLOUDFLARE_ACCOUNT_ID', env)?.trim().toLowerCase();
  if (configured) {
    if (!isCloudflareAccountId(configured)) throw new Error('GRUNT_CLOUDFLARE_ACCOUNT_ID is not a Cloudflare account ID');
    return [configured];
  }
  const body = await getJson(key, '/client/v4/accounts', fetcher, signal);
  return Array.isArray(body?.result) ? (body.result as { id?: unknown }[]).map(account => account?.id).filter(isCloudflareAccountId) : [];
}

// The token can see the pinned Gemma model on that account's Workers AI.
// This reads model metadata only; it spends no Neurons.
async function servesGemma(key: DirectVaultGrant, account: string, fetcher: typeof fetch, signal?: AbortSignal) {
  const body = await getJson(key, `/client/v4/accounts/${account}/ai/models/search?search=${encodeURIComponent(CLOUDFLARE_GEMMA.slice('@cf/google/'.length))}`, fetcher, signal);
  return body?.success === true && Array.isArray(body.result) && (body.result as { name?: unknown }[]).some(model => model?.name === CLOUDFLARE_GEMMA);
}

export async function setupCloudflare(options: {
  directory: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; notify(line: string): void;
}) {
  const { directory, signal, notify } = options;
  const env = options.env ?? process.env;
  const fetcher = options.fetcher ?? fetch;
  const id = 'cloudflare';
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error('Cloudflare Workers AI requires its current data-sharing approval');
  signal?.throwIfAborted();
  if (await new Cloudflare({ directory }).available()) {
    notify('Cloudflare Workers AI: saved access reused');
    return;
  }
  const key = await readVaultGrant(id, directory, env);
  if (!key) throw new Error('Cloudflare Workers AI needs a Cloudflare API token with Workers AI access: run usegrunt vault set cloudflare');
  for (const account of await accountIds(key, env, fetcher, signal)) {
    signal?.throwIfAborted();
    if (!await servesGemma(key, account, fetcher, signal)) continue;
    signal?.throwIfAborted();
    await writeCloudflareGrant({ account_id: account }, directory);
    notify('Cloudflare Workers AI: Gemma 4 connected through the local Grunt vault');
    return;
  }
  throw new Error('The Cloudflare API token in the local Grunt vault cannot reach Workers AI Gemma 4 on a listed account; set GRUNT_CLOUDFLARE_ACCOUNT_ID if the token lists none');
}
