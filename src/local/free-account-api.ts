import { constants } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readDataSharingConsent } from './data-sharing.js';
import { FreeApi, FREE_API_PROVIDERS } from './free-api.js';
import type { FreeApiGrant } from './free-api.js';
import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { GeminiApi } from './gemini.js';
import { credentialFingerprint, defaultProviderOrigin, readVaultGrant, validateDirectOrigin, withNamedLock, writeVaultEntry } from './vault.js';

export const freeAccountApiProviders = ['gemini', 'groq'] as const;
export type FreeAccountApiProvider = typeof freeAccountApiProviders[number];

export function isFreeAccountApiProvider(id: string): id is FreeAccountApiProvider {
  return freeAccountApiProviders.some(provider => provider === id);
}

export function freeAccountApiStore(id: FreeAccountApiProvider) {
  return { service: id, label: 'grunt', api_hosts: [new URL(defaultProviderOrigin(id)).hostname], auth_shape: 'bearer' };
}

async function verifiedGrant(id: FreeAccountApiProvider, directory: string): Promise<FreeApiGrant> {
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error(`${id} requires data-sharing approval`);
  const grant = await readVaultGrant(id, directory);
  if (!grant || grant.source !== 'squire') throw new Error(`${id} requires a free account connected through Squire`);
  const file = await openPrivateFile(join(directory, `${id}-free.json`), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 1024) throw new Error('Unsafe free account receipt');
    const receipt = JSON.parse(await file.readFile('utf8'));
    if (receipt?.credential_sha256 !== credentialFingerprint(grant)) throw new Error(`${id} key does not match the free account receipt`);
    return grant;
  } finally { await file.close(); }
}

export function freeAccountApi(id: FreeAccountApiProvider, directory: string, options: { fetcher?: typeof fetch; loadGrant?: () => Promise<FreeApiGrant> } = {}) {
  const settings = {
    ...options,
    expectedModel: FREE_API_PROVIDERS[id].model,
    loadGrant: options.loadGrant ?? (() => verifiedGrant(id, directory))
  };
  return id === 'gemini' ? new GeminiApi(settings) : new FreeApi(id, settings);
}

export async function setupFreeAccountApi(id: FreeAccountApiProvider, signupUrl: string, options: {
  directory: string;
  notify(line: string): void;
  signup(goal: string): Promise<FreeApiGrant>;
  background?: boolean;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}) {
  const { directory, notify, signal } = options;
  signal?.throwIfAborted();
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error(`${id} requires data-sharing approval`);
  if (await verifiedGrant(id, directory).catch(() => undefined)) {
    notify(`${id}: saved free account reused`);
    return;
  }
  if (options.background) throw new Error(`${id} has no verified free account`);
  const store = freeAccountApiStore(id);
  const goal = `Use the user's Squire-connected identity at ${signupUrl}. Reuse their free account or create one ordinary free account if needed. Verify in the console that the project or organization for this key is on the Free tier and has no active billing or payment method. If you cannot verify Free, stop without capturing. Never activate billing, enter payment details, top up, start a paid trial, or change the billing settings. Reuse a visible working key or create one key named grunt under that verified free project or organization. Capture it directly with service ${id}, label ${store.label}, api_hosts ${JSON.stringify(store.api_hosts)}, auth_shape bearer. Never include the key in the result. Finish after the free tier check and key capture.`;
  const grant = await options.signup(goal);
  const origin = validateDirectOrigin(id, grant.base_url);
  const source = freeAccountApi(id, directory, { loadGrant: async () => grant, ...(options.fetcher ? { fetcher: options.fetcher } : {}) });
  try {
    const probeSignal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60000)]);
    const reply = await source.complete({ model: id, cwd: directory, messages: [{ role: 'user', content: 'Reply with one word: ready' }],
      tools: [], stream: false, maxTokens: 256 }, probeSignal);
    probeSignal.throwIfAborted();
    if (!reply.text.trim()) throw new Error(`${id} returned no text in the free account probe`);
  } finally { await source.close(); }
  await withNamedLock(directory, `${id}-free-account`, async () => {
    signal?.throwIfAborted();
    const receipt = join(directory, `${id}-free.json`);
    const temporary = join(directory, `${id}-free.${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify({ credential_sha256: credentialFingerprint(grant) }), { mode: 0o600, flag: 'wx' });
      await writeVaultEntry(id, { api_key: grant.token, origin, source: 'squire' }, directory);
      await rename(temporary, receipt);
    } finally { await rm(temporary, { force: true }); }
  });
  notify(`${id}: verified free account connected through the local Grunt vault`);
}
