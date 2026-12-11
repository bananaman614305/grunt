import { bundledRegistry } from '../../registry.js';
import type { Adapter, Registry } from '../../registry.js';

export const KILO_FIXTURE_MODEL = 'particle-ai/particle-1:free';

export const historicalKilo: Adapter = {
  id: 'kilo', kind: 'model', tier: 'stable', weight: 0.1, modalities: ['text', 'image'],
  install: 'builtin:kilo', model: KILO_FIXTURE_MODEL
};

export function withHistoricalKilo(registry: Registry): Registry {
  const [first, ...remaining] = registry.adapters.map(adapter =>
    adapter.tier === 'stable' ? { ...adapter, weight: adapter.weight * (0.7 / 0.8) } : adapter
  );
  return {
    ...registry,
    adapters: [first!, { ...historicalKilo }, ...remaining],
    ...(registry.retired ? { retired: registry.retired.filter(id => id !== 'kilo') } : {})
  };
}

export const legacyKiloRegistry = withHistoricalKilo(bundledRegistry);
