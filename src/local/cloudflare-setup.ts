import { readDataSharingConsent } from './data-sharing.js';
import { Cloudflare, CLOUDFLARE_GEMMA, CLOUDFLARE_ORIGIN, isCloudflareAccountId, writeCloudflareGrant } from './cloudflare.js';
import { resolveSquireGrant } from './provider-grant.js';
import type { BrowserSquire, SetupSquire } from './setup.js';

type Squire = SetupSquire & Partial<Pick<BrowserSquire, 'call'>>;
interface SummaryCredential {
  reference?: unknown; service?: unknown; label?: unknown; field_names?: unknown; allowed_hosts?: unknown; auth_strategy?: unknown;
}
const HOST = new URL(CLOUDFLARE_ORIGIN).host;

// Cloudflare keys live in the user's own Squire vault (service cloudflare).
// A single-value API token allowed on api.cloudflare.com is a candidate.
function candidates(credentials: unknown): string[] {
  if (!Array.isArray(credentials)) throw new Error('Cloudflare vault lookup did not complete');
  return (credentials as SummaryCredential[]).filter(credential =>
    typeof credential?.service === 'string' && credential.service.trim().toLowerCase() === 'cloudflare'
    && typeof credential.reference === 'string' && credential.reference.startsWith('vault://')
    && (credential.auth_strategy === undefined || credential.auth_strategy === 'api_key')
    && Array.isArray(credential.field_names) && credential.field_names.length === 1
    && Array.isArray(credential.allowed_hosts) && credential.allowed_hosts.includes(HOST)
  ).map(credential => credential.reference as string);
}

async function getJson(squire: Required<Pick<Squire, 'call'>>, reference: string, path: string): Promise<Record<string, unknown> | undefined> {
  const result = await squire.call('use_credential', {
    reference, http: { method: 'GET', url: `${CLOUDFLARE_ORIGIN}${path}`, headers: { Authorization: 'Bearer ${SECRET}' } }
  }).catch(() => undefined);
  const response = result?.response as { status?: unknown; body?: unknown; truncated?: unknown } | undefined;
  if (response?.status !== 200 || typeof response.body !== 'string' || response.truncated === true) return undefined;
  try { return JSON.parse(response.body) as Record<string, unknown>; } catch { return undefined; }
}

// Account IDs any of the user's Cloudflare tokens can list. A token scoped only
// to Workers AI may list none, so every candidate token contributes.
async function accountIds(squire: Required<Pick<Squire, 'call'>>, references: readonly string[]) {
  const ids = new Set<string>();
  for (const reference of references) {
    const body = await getJson(squire, reference, '/client/v4/accounts');
    if (Array.isArray(body?.result)) for (const account of body.result as { id?: unknown }[]) if (isCloudflareAccountId(account?.id)) ids.add(account.id);
  }
  return [...ids];
}

// A token that can see the pinned Gemma model on that account's Workers AI.
// This reads model metadata only; it spends no Neurons.
async function servesGemma(squire: Required<Pick<Squire, 'call'>>, reference: string, account: string) {
  const body = await getJson(squire, reference, `/client/v4/accounts/${account}/ai/models/search?search=${encodeURIComponent(CLOUDFLARE_GEMMA.slice('@cf/google/'.length))}`);
  return body?.success === true && Array.isArray(body.result) && (body.result as { name?: unknown }[]).some(model => model?.name === CLOUDFLARE_GEMMA);
}

export async function setupCloudflare(options: {
  directory: string; squire: Squire; signal?: AbortSignal; background?: boolean; connect?: () => Promise<void>; notify(line: string): void;
}) {
  const { directory, squire, signal, notify } = options;
  const id = 'cloudflare';
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error('Cloudflare Workers AI requires its current data-sharing approval');
  signal?.throwIfAborted();
  if (await new Cloudflare({ directory }).available()) {
    notify('Cloudflare Workers AI: saved access reused');
    return;
  }
  await options.connect?.();
  signal?.throwIfAborted();
  if (!squire.call) throw new Error('Cloudflare Workers AI requires service-scoped vault lookup');
  const caller = { call: squire.call.bind(squire) };
  const references = candidates((await caller.call('list_credentials', { service: id, fields: 'summary' })).credentials);
  if (!references.length) throw new Error('Cloudflare Workers AI needs a Cloudflare API token in Trusty Squire (service cloudflare)');
  const accounts = await accountIds(caller, references);
  signal?.throwIfAborted();
  for (const account of accounts) {
    for (const reference of references) {
      signal?.throwIfAborted();
      if (!await servesGemma(caller, reference, account)) continue;
      const grant = await resolveSquireGrant(id, reference, squire, {
        directory, ...(signal ? { signal } : {}), ...(options.background !== undefined ? { background: options.background } : {}), notify
      });
      signal?.throwIfAborted();
      if (grant.storedInVault) await writeCloudflareGrant({ account_id: account }, directory);
      else await writeCloudflareGrant({ base_url: grant.base_url, token: grant.token, account_id: account }, directory);
      notify('Cloudflare Workers AI: Gemma 4 connected through Trusty Squire');
      return;
    }
  }
  throw new Error('No Cloudflare token in Trusty Squire can reach Workers AI Gemma 4 on a listed account');
}
