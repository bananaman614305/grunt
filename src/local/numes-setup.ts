import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dataSharingAccepted } from './data-sharing.js';
import { clearDeadKeys, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { Numes } from './numes.js';
import { writePrivateFileAtomic } from './private-file.js';
import { withAvailabilityFailureCapture } from './provider-error.js';
import { isAccountRefusal, recordProviderRefusal } from './provider-refusal.js';
import { SourceError } from './source-contract.js';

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

  const select = (includeDeadReferences = false) => listSquireApiKeyCredentials(squire, {
    service: id,
    label: 'Grunt Free',
    host: 'api.numes.ai',
    displayName: 'Numes',
    rejectMalformedMessage: 'Numes Grunt Free credential needs a single API key with api.numes.ai as its first host',
    ...(includeDeadReferences ? {} : { directory })
  });
  const findWorking = async (items: Awaited<ReturnType<typeof select>>) => {
    const errors = new Map<string, unknown>();
    const grants = new Map<string, Awaited<ReturnType<typeof resolveSquireGrant>>>();
    let activeRef = '';
    const grant = await firstWorkingGrant(
      items.map(item => item.reference),
      async reference => {
        activeRef = reference;
        const resolved = await resolveSquireGrant(id, reference, squire, {
          directory,
          ...(signal ? { signal } : {}),
          ...(options.background !== undefined ? { background: options.background } : {}),
          notify
        });
        grants.set(reference, resolved);
        return resolved;
      },
      candidate => withAvailabilityFailureCapture(async slot => {
        const ok = await new Numes({ directory, loadGrant: async () => candidate }).available();
        if (!ok && slot.error !== undefined && activeRef) errors.set(activeRef, slot.error);
        return ok;
      }),
      signal
    );
    return { grant, errors, grants };
  };
  let matches = await select();
  const initial = matches.length
    ? await findWorking(matches)
    : { grant: undefined, errors: new Map<string, unknown>(), grants: new Map<string, Awaited<ReturnType<typeof resolveSquireGrant>>>() };
  let { grant } = initial;
  const { errors, grants } = initial;
  if (!grant) {
    let authRejected = 0;
    for (const item of matches) {
      const failure = errors.get(item.reference);
      if (isAccountRefusal(failure)) throw await recordProviderRefusal(directory, id, failure);
      if (isKeyAuthRejection(failure)) {
        authRejected++;
        const resolved = grants.get(item.reference);
        const status = failure instanceof SourceError ? failure.diagnostics?.httpStatus : undefined;
        await recordDeadKey(directory, id, {
          reference: item.reference,
          ...(resolved ? { grant: resolved } : {}),
          ...(status !== undefined ? { httpStatus: status } : {})
        }).catch(() => {});
      }
    }
    if (matches.length > 0 && authRejected < matches.length) {
      throw new Error('Numes free routes are unavailable. Run: usegrunt add numes');
    }
    if (!squire.signup) throw new Error(`Numes setup requires a browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
    signal?.throwIfAborted();
    const runSignup = async () => {
      await squire.signup!(id, 'https://numes.ai/dashboard',
        `Reuse this user's Numes account with the Google identity already connected to Squire, or create one ordinary free account if none exists. Use Squire's configured verification tools, including its configured CAPTCHA solver when needed. No duplicate account, payment method, top-up, or paid plan. Reuse or create one dedicated Grunt Free USD inference key with a numeric 0 spending limit and no reset. Verify the saved spending cap is exactly zero and keep it there. Capture the key directly into Squire under service numes, label Grunt Free, auth_shape bearer and api_hosts ["api.numes.ai"]. Never show, return or fetch the key.`);
      matches = await select();
      if (!matches.length) matches = await select(true);
      if (!matches.length) throw new Error('Numes needs one unambiguous free-route vault credential. Run: usegrunt add numes');
      signal?.throwIfAborted();
      return (await findWorking(matches)).grant;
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
