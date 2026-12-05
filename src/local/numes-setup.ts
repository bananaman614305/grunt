import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dataSharingAccepted } from './data-sharing.js';
import { clearDeadKeys, recordDeadKey } from './dead-key.js';
import { Numes } from './numes.js';
import { writePrivateFileAtomic } from './private-file.js';

import { firstWorkingGrant, listSquireApiKeyCredentials, resolveSquireGrant } from './provider-grant.js';
import { validateDirectOrigin, writeVaultEntry } from './vault.js';
import type { SquireSetupClient } from './setup-squire.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';

type Squire = SquireSetupClient;

export async function setupNumes(options: {
  directory: string; squire: Squire; signal?: AbortSignal; background?: boolean; connect?: () => Promise<void>; notify(line: string): void;
}) {
  const { directory, squire, signal, notify } = options;
  const id = 'numes';
  if (!dataSharingAccepted(id)) throw new Error('Numes requires its current data-sharing approval. Run: usegrunt add numes');
  signal?.throwIfAborted();
  if (await new Numes({ directory }).available()) {
    notify('Numes: verified free access reused');
    return 'reused' as const;
  }
  await options.connect?.();
  signal?.throwIfAborted();

  const select = () => listSquireApiKeyCredentials(squire, {
    service: id,
    label: 'Grunt Free',
    host: 'api.numes.ai',
    displayName: 'Numes',
    rejectMalformedMessage: 'Numes Grunt Free credential needs a single API key with api.numes.ai as its first host',
    directory
  });
  const findWorking = (items: Awaited<ReturnType<typeof select>>) => firstWorkingGrant(
    items.map(item => item.reference),
    reference => resolveSquireGrant(id, reference, squire, {
      directory,
      ...(signal ? { signal } : {}),
      ...(options.background !== undefined ? { background: options.background } : {}),
      notify
    }),
    grant => new Numes({ directory, loadGrant: async () => grant }).available(),
    signal
  );
  let matches = await select();
  let grant = matches.length ? await findWorking(matches) : undefined;
  if (!grant) {
    for (const dead of matches) await recordDeadKey(directory, id, { reference: dead.reference }).catch(() => {});
    if (!squire.signup) throw new Error(`Numes setup requires a browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
    signal?.throwIfAborted();
    const runSignup = async () => {
      await squire.signup!(id, 'https://numes.ai/dashboard',
        `Reuse this user's Numes account with the Google identity already connected to Squire, or create one ordinary free account if none exists. Use Squire's configured verification tools, including its configured CAPTCHA solver when needed. No duplicate account, payment method, top-up, or paid plan. Reuse or create one dedicated Grunt Free USD inference key with a numeric 0 spending limit and no reset. Verify the saved spending cap is exactly zero and keep it there. Capture the key directly into Squire under service numes, label Grunt Free, auth_shape bearer and api_hosts ["api.numes.ai"]. Never show, return or fetch the key.`);
      matches = await select();
      if (!matches.length) throw new Error('Numes needs one unambiguous free-route vault credential. Run: usegrunt add numes');
      signal?.throwIfAborted();
      return findWorking(matches);
    };
    grant = squire.withStagedCapture ? await squire.withStagedCapture(id, runSignup) : await runSignup();
  }
  if (!grant) throw new Error('Numes free routes are unavailable. Run: usegrunt add numes');
  signal?.throwIfAborted();
  await clearDeadKeys(directory, id).catch(() => {});

  if (grant.transport === 'direct') {
    if (!grant.storedInVault) {
      await writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory);
    }
    await rm(join(directory, 'numes.json'), { force: true });
    notify('Numes: verified free route connected through local Grunt vault');
    return;
  }
  await writePrivateFileAtomic(join(directory, 'numes.json'), JSON.stringify({ base_url: grant.base_url, token: grant.token }), { signal });
  notify('Numes: verified free route connected through Trusty Squire');
}
