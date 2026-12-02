import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readDataSharingConsent } from './data-sharing.js';
import { CrowLLM } from './crowllm.js';
import { firstWorkingGrant, listSquireApiKeyCredentials, resolveSquireGrant, writePrivateProviderGrant } from './provider-grant.js';
import type { SquireSetupClient } from './setup-squire.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';

type Squire = SquireSetupClient;

export async function setupCrowLLM({ directory, squire, notify, connect, signal, background }: {
  directory: string;
  squire: Squire;
  notify(line: string): void;
  connect?: () => Promise<void>;
  signal?: AbortSignal;
  background: boolean;
}) {
  const id = 'crowllm';
  if (!(await readDataSharingConsent(directory, [id])).includes(id)) throw new Error('CrowLLM requires its current data-sharing approval. Run: usegrunt add crowllm');
  signal?.throwIfAborted();
  if (await new CrowLLM({ directory }).available()) {
    notify('CrowLLM: verified zero-price GLM route reused');
    return 'reused' as const;
  }
  await connect?.();
  signal?.throwIfAborted();

  const select = () => listSquireApiKeyCredentials(squire, {
    service: id,
    label: 'Grunt Free',
    host: 'crowllm.com',
    displayName: 'CrowLLM'
  });

  let matches = await select();
  if (!matches.length) {
    if (!squire.signup) throw new Error(`CrowLLM setup requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
    signal?.throwIfAborted();
    await squire.signup(id, 'https://crowllm.com/keys',
      'Reuse this user’s CrowLLM account and existing connected Google or GitHub identity. Use Squire’s configured verification tools, including its configured CAPTCHA solver when needed. Do not create another account, buy credits, add payment details, enable automatic top-ups, or activate a paid plan. Reuse or create one API key named Grunt Free and capture it directly into Squire under service crowllm, label Grunt Free, auth_shape bearer and api_hosts ["crowllm.com"]. Never show or return its value. Grunt will verify the exact zero-price GLM route before inference.');
    matches = await select();
  }
  if (!matches.length) throw new Error('CrowLLM needs one unambiguous zero-price GLM route vault entry. Run: usegrunt add crowllm');
  signal?.throwIfAborted();
  const grant = await firstWorkingGrant(
    matches.map(item => item.reference!),
    reference => resolveSquireGrant(id, reference, squire, { directory, ...(signal ? { signal } : {}), background, notify }),
    grant => new CrowLLM({ directory, loadGrant: async () => grant }).available(),
    signal
  );
  if (!grant) throw new Error('CrowLLM zero-price GLM route could not be verified. Run: usegrunt add crowllm');
  signal?.throwIfAborted();
  if (grant.storedInVault) {
    await rm(join(directory, `${id}.json`), { force: true });
    notify('CrowLLM: verified zero-price GLM route connected through local Grunt vault');
    return;
  }
  await writePrivateProviderGrant(id, { base_url: grant.base_url, token: grant.token }, directory);
  notify('CrowLLM: verified zero-price GLM route connected through Trusty Squire');
}
