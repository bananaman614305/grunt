import { bundledRegistry, bundledRuntimeRegistry } from '../../registry.js';
import type { Adapter, Registry } from '../../registry.js';

export const KILO_FIXTURE_MODEL = 'particle-ai/particle-1:free';

export const historicalKilo: Adapter = {
  id: 'kilo', kind: 'model', modalities: ['text', 'image'],
  install: 'builtin:kilo', model: KILO_FIXTURE_MODEL
};

export function withHistoricalKilo(registry: Registry): Registry {
  if (registry.adapters.some(adapter => adapter.id === 'kilo')) {
    return structuredClone(registry);
  }
  const [first, ...remaining] = registry.adapters.map(adapter => ({ ...adapter }));
  return {
    ...registry,
    adapters: [first!, { ...historicalKilo }, ...remaining],
    ...(registry.retired ? { retired: registry.retired.filter(id => id !== 'kilo') } : {})
  };
}

export const rawKiloRegistry = withHistoricalKilo(bundledRegistry);
export const legacyKiloRegistry = withHistoricalKilo(bundledRuntimeRegistry);
