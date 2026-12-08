import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { dataSharingAccepted } from './data-sharing.js';
import { clearDeadKeys, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { CrowLLM } from './crowllm.js';
import { withAvailabilityFailureCapture } from './provider-error.js';
import { isAccountRefusal, recordProviderRefusal } from './provider-refusal.js';
import { SourceError } from './source-contract.js';
import { firstWorkingGrant, listSquireApiKeyCredentials, resolveSquireGrant, writePrivateProviderGrant } from './provider-grant.js';
import { validateDirectOrigin, writeVaultEntry } from './vault.js';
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
  if (!dataSharingAccepted(id)) throw new Error('CrowLLM requires its current data-sharing approval. Run: usegrunt add crowllm');
  signal?.throwIfAborted();
  if (await new CrowLLM({ directory }).available()) {
    notify('CrowLLM: verified zero-price GLM route reused');
    return 'reused' as const;
  }
  await connect?.();
  signal?.throwIfAborted();

  const select = (includeDeadReferences = false) => listSquireApiKeyCredentials(squire, {
    service: id,
    label: 'Grunt Free',
    host: 'crowllm.com',
    displayName: 'CrowLLM',
    ...(includeDeadReferences ? {} : { directory })
  });

  const findWorking = async (items: Awaited<ReturnType<typeof select>>) => {
    const errors = new Map<string, unknown>();
    const grants = new Map<string, Awaited<ReturnType<typeof resolveSquireGrant>>>();
    let activeRef = '';
    const grant = await firstWorkingGrant(
      items.map(item => item.reference!),
      async reference => {
        activeRef = reference;
        const resolved = await resolveSquireGrant(id, reference, squire, { directory, ...(signal ? { signal } : {}), background, notify });
        grants.set(reference, resolved);
        return resolved;
      },
      candidate => withAvailabilityFailureCapture(async slot => {
        const ok = await new CrowLLM({ directory, loadGrant: async () => candidate }).available();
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
      const failure = errors.get(item.reference!);
      if (isAccountRefusal(failure)) throw await recordProviderRefusal(directory, id, failure);
      if (isKeyAuthRejection(failure)) {
        authRejected++;
        const resolved = grants.get(item.reference!);
        const status = failure instanceof SourceError ? failure.diagnostics?.httpStatus : undefined;
        await recordDeadKey(directory, id, {
          reference: item.reference!,
          ...(resolved ? { grant: resolved } : {}),
          ...(status !== undefined ? { httpStatus: status } : {})
        }).catch(() => {});
      }
    }
    if (matches.length > 0 && authRejected < matches.length) {
      throw new Error('CrowLLM zero-price GLM route could not be verified. Run: usegrunt add crowllm');
    }
    if (!squire.signup) throw new Error(`CrowLLM setup requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
    signal?.throwIfAborted();
    const runSignup = async () => {
      await squire.signup!(id, 'https://crowllm.com/keys', [
        'Reuse this user’s CrowLLM account. Prefer the connected GitHub identity where offered.',
        'If /keys redirects to onboarding, press Start setup. Select Code generation & completion and press Next step.',
        'For this local coding setup, select Engineering and Just me, then press Next step. If asked how you heard about CrowLLM, choose Somewhere else and press Next step.',
        'On the API Key step or the Keys page, reuse or create one API key named Grunt Free.',
        'Capture it directly into Squire under service crowllm, label Grunt Free, auth_shape bearer and api_hosts ["crowllm.com"]. Never show or return its value.',
        'Use Squire’s configured verification tools. Do not create another account, buy credits, add payment details, enable automatic top-ups, or activate a paid plan.',
        'Grunt will verify the exact zero-price GLM route before inference.'
      ].join(' '), { key_name: 'Grunt Free' });
      matches = await select();
      if (!matches.length) matches = await select(true);
      if (!matches.length) throw new Error('CrowLLM needs one unambiguous zero-price GLM route vault entry. Run: usegrunt add crowllm');
      signal?.throwIfAborted();
      return (await findWorking(matches)).grant;
    };
    grant = squire.withStagedCapture ? await squire.withStagedCapture(id, runSignup) : await runSignup();
  }
  if (!grant) throw new Error('CrowLLM zero-price GLM route could not be verified. Run: usegrunt add crowllm');
  signal?.throwIfAborted();
  await clearDeadKeys(directory, id).catch(() => {});
  if (grant.transport === 'direct') {
    if (!grant.storedInVault) {
      await writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory);
    }
    await rm(join(directory, `${id}.json`), { force: true });
    notify('CrowLLM: verified zero-price GLM route connected through local Grunt vault');
    return;
  }
  await writePrivateProviderGrant(id, { base_url: grant.base_url, token: grant.token }, directory);
  notify('CrowLLM: verified zero-price GLM route connected through Trusty Squire');
}
