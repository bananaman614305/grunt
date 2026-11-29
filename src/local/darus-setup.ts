import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readDataSharingConsent } from './data-sharing.js';
import { Darus, DARUS_HOST, DARUS_MODEL } from './darus.js';
import { firstWorkingGrant, resolveSquireGrant, writePrivateProviderGrant } from './provider-grant.js';
import type { BrowserSquire, SetupSquire } from './setup.js';

export const DARUS_STORE = { service: 'darus', label: 'Grunt Free', api_hosts: [DARUS_HOST], auth_shape: 'bearer' } as const;
type Squire = SetupSquire & Partial<Pick<BrowserSquire, 'signup' | 'call'>>;
interface Credential { service?: string; label?: string; reference?: string; allowed_hosts?: string[]; field_names?: string[]; auth_strategy?: string }
export async function setupDarus({ directory, squire, notify, connect, signal, background }: {
  directory: string; squire: Squire; notify(line: string): void; connect?: () => Promise<void>; signal?: AbortSignal; background: boolean;
}) {
  const id = DARUS_STORE.service;
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error('Darus requires current data-sharing approval');
  signal?.throwIfAborted();
  if (await new Darus({ directory }).available()) { notify('Darus: protected daily free route reused'); return; }
  await connect?.();
  const select = async () => {
    if (!squire.call) throw new Error('Darus requires scoped vault lookup');
    const result = await squire.call('list_credentials', { service: id, fields: 'summary' });
    if (!Array.isArray(result.credentials)) throw new Error('Darus vault lookup incomplete');
    return (result.credentials as Credential[]).filter(item => item?.service === id
      && ['Grunt Free', 'personal-free'].includes(item.label ?? '') && item.reference?.startsWith('vault://')
      && item.allowed_hosts?.includes(DARUS_HOST) && item.allowed_hosts.every(host => [DARUS_HOST, 'darusalfatah.id', '*.darusalfatah.id'].includes(host))
      && (item.auth_strategy === undefined || item.auth_strategy === 'api_key')
      && item.field_names?.length === 1 && /^(value|api_?key|token|key)$/i.test(item.field_names[0]!));
  };
  let matches = await select();
  if (!matches.length) {
    if (!squire.signup) throw new Error('Darus requires browser-capable Trusty Squire');
    signal?.throwIfAborted();
    await squire.signup(id, `https://${DARUS_HOST}/masuk`,
      `Reuse this user's existing Darus account and connected identity. The connected email may already have a Darus account whose password is not known: first sign in by resetting that account's password through the site's own email reset ('Lupa password?' on /masuk), never by registering it again. Only if the reset finds no account for this email, create one ordinary free account. Use Squire's configured verification tools, including its configured CAPTCHA solver when needed; pause only if Squire cannot complete a required verification. Never skip or forge verification. Do not add a card, pay, top up, choose a paid tier, or create another account. In dashboard AI turn Simpan Saldo / Protect Balance ON, so exhaustion stops rather than drawing wallet credit; never disable it. Use only ${DARUS_MODEL}. Then capture this account's API key directly into Squire service darus, label ${DARUS_STORE.label}, auth_shape bearer, api_hosts ["${DARUS_HOST}"]: reuse the key the account already has, and create one only if it has none. Never return its value. Grunt checks the free tier's allowance itself. Stop if access needs payment, SMS, Discord or Telegram verification. Do not perform check-in, referral or wallet reward actions.`);
    matches = await select();
  }
  if (!matches.length) throw new Error('Darus requires one unambiguous scoped free API key');
  signal?.throwIfAborted();
  const grant = await firstWorkingGrant(
    matches.map(item => item.reference!),
    reference => resolveSquireGrant(id, reference, squire, { directory, ...(signal ? { signal } : {}), background, notify }),
    grant => new Darus({ directory, loadGrant: async () => grant }).available(),
    signal
  );
  if (!grant) throw new Error('Darus protected free entitlement could not be verified');
  signal?.throwIfAborted();
  if (grant.storedInVault) {
    await rm(join(directory, `${id}.json`), { force: true });
    notify('Darus: protected daily free route connected through local Grunt vault; Grunt will verify a live reply.');
    return;
  }
  await writePrivateProviderGrant(id, { base_url: grant.base_url, token: grant.token }, directory);
  notify('Darus: protected daily free route connected; Grunt will verify a live reply.');
}
