import { bundledRegistry, bundledRuntimeRegistry } from '../../registry.js';
import type { Adapter, Registry } from '../../registry.js';

export const KILO_FIXTURE_MODEL = 'particle-ai/particle-1:free';

export const historicalKilo: Adapter = {
  id: 'kilo', kind: 'model', modalities: ['text', 'image'],
  install: 'builtin:kilo', model: KILO_FIXTURE_MODEL
};

export const historicalCheapLlm: Adapter = {
  id: 'cheapllm',
  kind: 'model',
  modalities: ['text'],
  install: 'declarative:openai',
  signup: 'https://cheapllm.shop/signup',
  expires: '2027-01-08',
  hints: "On /signup select Continue with GitHub and authorize the read-only identity request. Use only the user's own account without a saved payment method or priority credit. On /dashboard capture the first-key dialog with Copy. For an existing account, press New key, enter the supplied key_name in the browser's name prompt, then capture the newly shown key. Never buy priority credit or add a payment method.",
  declarative: {
    baseUrl: 'https://cheapllm.shop',
    apiPath: '/v1/chat/completions',
    modelsEndpoint: '/v1/models',
    zeroPriceCheck: 'none',
    stream: true,
    disclosure: 'Prompts, tool definitions and tool results go to CheapLLM and its inference upstream. Use only your own account on the cardless Free tier. Upstream retention and training guarantees are not independently verified.',
    policyVersion: '2026-12-08',
    policyUrl: 'https://cheapllm.shop/privacy',
    name: 'CheapLLM',
    setupKeyName: 'Grunt Free'
  }
};

export function withHistoricalKilo(registry: Registry): Registry {
  const next = structuredClone(registry);
  if (!next.adapters.some(adapter => adapter.id === 'kilo')) {
    const [first, ...remaining] = next.adapters;
    next.adapters = [first!, structuredClone(historicalKilo), ...remaining];
  }
  if (!next.adapters.some(adapter => adapter.id === 'cheapllm')) {
    next.adapters.push(structuredClone(historicalCheapLlm));
  }
  if (next.retired) {
    next.retired = next.retired.filter(id => id !== 'kilo' && id !== 'cheapllm');
  }
  return next;
}

export const rawKiloRegistry = withHistoricalKilo(bundledRegistry);
export const legacyKiloRegistry = withHistoricalKilo(bundledRuntimeRegistry);
