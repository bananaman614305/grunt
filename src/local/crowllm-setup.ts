import { CrowLLM } from './crowllm.js';
import { setupSquireApiKeyProvider, type ApiKeySetupOptions } from './squire-api-key-setup.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';

export function setupCrowLLM(options: ApiKeySetupOptions) {
  return setupSquireApiKeyProvider(options, {
    lookup: { service: 'crowllm', label: 'Grunt Free', host: 'crowllm.com', displayName: 'CrowLLM' },
    available: grant => new CrowLLM({ directory: options.directory, ...(grant ? { loadGrant: async () => grant } : {}) }).available(options.signal),
    approval: 'CrowLLM requires its current data-sharing approval. Run: usegrunt add crowllm',
    reused: 'CrowLLM: verified zero-price GLM route reused',
    unavailable: 'CrowLLM zero-price GLM route could not be verified. Run: usegrunt add crowllm',
    missing: 'CrowLLM needs one unambiguous zero-price GLM route vault entry. Run: usegrunt add crowllm',
    connected: transport => 'CrowLLM: verified zero-price GLM route connected through ' + transport,
    browser: {
      required: `CrowLLM setup requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`,
      signup: signup => signup('crowllm', 'https://crowllm.com/keys', [
        'Reuse this user’s CrowLLM account. Prefer the connected GitHub identity where offered.',
        'If /keys redirects to onboarding, press Start setup. Select Code generation & completion and press Next step.',
        'For this local coding setup, select Engineering and Just me, then press Next step. If asked how you heard about CrowLLM, choose Somewhere else and press Next step.',
        'On the API Key step or the Keys page, reuse or create one API key named Grunt Free.',
        'Capture it directly into Squire under service crowllm, label Grunt Free, auth_shape bearer and api_hosts ["crowllm.com"]. Never show or return its value.',
        'Use Squire’s configured verification tools. Do not create another account, buy credits, add payment details, enable automatic top-ups, or activate a paid plan.',
        'Grunt will verify the exact zero-price GLM route before inference.'
      ].join(' '), { key_name: 'Grunt Free' })
    }
  });
}
