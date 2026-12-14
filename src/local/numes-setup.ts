import { Numes } from './numes.js';
import { setupSquireApiKeyProvider, type ApiKeySetupOptions } from './squire-api-key-setup.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';

export function setupNumes(options: ApiKeySetupOptions) {
  return setupSquireApiKeyProvider(options, {
    lookup: { service: 'numes', label: 'Grunt Free', host: 'api.numes.ai', displayName: 'Numes',
      rejectMalformedMessage: 'Numes Grunt Free credential needs a single API key with api.numes.ai as its first host' },
    available: grant => new Numes({ directory: options.directory, ...(grant ? { loadGrant: async () => grant } : {}) }).available(options.signal),
    approval: 'Numes requires its current data-sharing approval. Run: usegrunt add numes',
    reused: 'Numes: verified free access reused',
    unavailable: 'Numes free routes are unavailable. Run: usegrunt add numes',
    missing: 'Numes needs one unambiguous free-route vault credential. Run: usegrunt add numes',
    connected: transport => 'Numes: verified free route connected through ' + transport,
    browser: {
      required: `Numes setup requires a browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`,
      signup: signup => signup('numes', 'https://numes.ai/dashboard',
        `Reuse this user's Numes account with the Google identity already connected to Squire, or create one ordinary free account if none exists. Use Squire's configured verification tools, including its configured CAPTCHA solver when needed. No duplicate account, payment method, top-up, or paid plan. Reuse or create one dedicated Grunt Free USD inference key with a numeric 0 spending limit and no reset. Verify the saved spending cap is exactly zero and keep it there. Capture the key directly into Squire under service numes, label Grunt Free, auth_shape bearer and api_hosts ["api.numes.ai"]. Never show, return or fetch the key.`)
    }
  });
}
