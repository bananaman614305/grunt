import { Ifm, IFM_HOST, IFM_SERVICE } from './ifm.js';
import { setupSquireApiKeyProvider, type ApiKeySetupOptions } from './squire-api-key-setup.js';

export const IFM_STORE = { service: IFM_SERVICE, label: 'Grunt Free', api_hosts: [IFM_HOST], auth_shape: 'bearer' } as const;
/**
 * Connects an IFM key the person already holds. Unlike the other sources, this setup never signs up: IFM's
 * price, terms and data practices are unverified, so the person creates the account and key themselves and
 * stores the key in Trusty Squire under service ifm, label Grunt Free, host api.ifm.ai.
 */
export function setupIfm(options: ApiKeySetupOptions) {
  return setupSquireApiKeyProvider(options, {
    lookup: { service: IFM_STORE.service, label: IFM_STORE.label, host: IFM_HOST, displayName: 'IFM', exactHost: true },
    available: grant => new Ifm({ directory: options.directory, ...(grant ? { loadGrant: async () => grant } : {}) }).available(options.signal),
    approval: 'IFM requires its current data-sharing approval',
    reused: 'IFM: K2 Horizon route reused',
    unavailable: 'IFM K2 Horizon route could not be verified',
    missing: 'IFM needs a key you created yourself, stored in Trusty Squire as service ifm, label Grunt Free, host api.ifm.ai',
    connected: transport => 'IFM: K2 Horizon connected through ' + transport + '; price and terms remain unverified by Grunt'
  });
}
