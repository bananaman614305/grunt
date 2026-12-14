import { dataSharingAccepted } from './data-sharing.js';
import { clearDeadKeys, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { AccountParkingError, withAvailabilityFailureCapture } from './provider-error.js';
import { isAccountRefusal, recordProviderRefusal } from './provider-refusal.js';
import { SetupOwnerAction } from './setup-failure.js';
import { SourceError } from './source-contract.js';
import { firstWorkingGrant, resolveSquireGrant, persistResolvedGrant, type ProviderGrant } from './provider-grant.js';
import { listSquireApiKeyCredentials, type SquireSetupClient, type SquireApiKeyLookup } from './setup-squire.js';
import type { VaultProvider } from './vault.js';

export interface ApiKeySetupOptions {
  directory: string;
  squire: SquireSetupClient;
  signal?: AbortSignal;
  background?: boolean;
  connect?: () => Promise<void>;
  notify(line: string): void;
}

interface ApiKeySetup {
  lookup: SquireApiKeyLookup & { service: VaultProvider };
  available(grant?: ProviderGrant): Promise<boolean>;
  approval: string;
  reused: string;
  unavailable: string;
  missing: string;
  connected(transport: string): string;
  browser?: {
    required: string;
    signup: (signup: NonNullable<SquireSetupClient['signup']>) => Promise<void>;
  };
}

export async function setupSquireApiKeyProvider(options: ApiKeySetupOptions, setup: ApiKeySetup) {
  const { directory, squire, signal, notify } = options;
  const id = setup.lookup.service;
  if (!dataSharingAccepted(id)) throw new Error(setup.approval);
  signal?.throwIfAborted();
  if (await setup.available()) {
    notify(setup.reused);
    return 'reused' as const;
  }
  await options.connect?.();
  signal?.throwIfAborted();
  const select = (includeDead = false) => listSquireApiKeyCredentials(squire, {
    ...setup.lookup, ...(includeDead ? {} : { directory })
  });

  async function probe(items: Awaited<ReturnType<typeof select>>) {
    let refusal: unknown;
    const rejected = new Map<string, { grant: ProviderGrant; error: SourceError }>();
    const grant = await firstWorkingGrant(
      items.map(item => item.reference),
      reference => resolveSquireGrant(id, reference, squire, {
        directory, ...(signal ? { signal } : {}), background: options.background ?? false, notify
      }),
      (candidate, reference) => withAvailabilityFailureCapture(async slot => {
        const ok = await setup.available(candidate);
        if (!ok && (slot.error instanceof AccountParkingError || slot.error instanceof SetupOwnerAction)) throw slot.error;
        if (!ok && isAccountRefusal(slot.error)) refusal ??= slot.error;
        if (!ok && slot.error instanceof SourceError && isKeyAuthRejection(slot.error)) {
          rejected.set(reference, { grant: candidate, error: slot.error });
        }
        return ok;
      }),
      signal
    ).catch(async error => {
      if (error instanceof SetupOwnerAction) throw error;
      if (isAccountRefusal(error)) throw await recordProviderRefusal(directory, id, error);
      throw error;
    });
    if (!grant) {
      if (refusal) throw await recordProviderRefusal(directory, id, refusal);
      for (const [reference, rejection] of rejected) {
        const status = rejection.error.diagnostics?.httpStatus;
        await recordDeadKey(directory, id, {
          reference, grant: rejection.grant, ...(status !== undefined ? { httpStatus: status } : {})
        }).catch(() => {});
      }
      if (rejected.size < items.length) throw new Error(setup.unavailable);
    }
    return grant;
  }

  const matches = await select();
  let grant = await probe(matches);
  if (!grant) {
    const browser = setup.browser;
    if (!browser) throw new Error(matches.length ? setup.unavailable : setup.missing);
    if (!squire.signup) throw new Error(browser.required);
    const signup = squire.signup.bind(squire);
    signal?.throwIfAborted();
    const runSignup = async () => {
      await browser.signup(signup);
      let captured = await select();
      if (!captured.length) captured = await select(true);
      if (!captured.length) throw new Error(setup.missing);
      return probe(captured);
    };
    grant = squire.withStagedCapture ? await squire.withStagedCapture(id, runSignup) : await runSignup();
  }
  if (!grant) throw new Error(setup.unavailable);
  await persistResolvedGrant(id, grant, directory, signal);
  await clearDeadKeys(directory, id).catch(() => {});
  notify(setup.connected(grant.transport === 'direct' ? 'local Grunt vault' : 'Trusty Squire'));
}
