import { bundledRuntimeRegistry } from '../../registry.js';
import type { Registry } from '../../registry.js';

// A test publication admits these exact aliases for one installed adapter.
export function registryWithPool(id: string, models: readonly string[]): Registry {
  const adapter = bundledRuntimeRegistry.adapters.find(entry => entry.id === id);
  if (!adapter) throw new Error(`Unknown fixture provider ${id}`);
  const { model: _model, ...route } = adapter;
  return {
    ...bundledRuntimeRegistry,
    modelScores: [{
      family: 'Test models',
      score: 100,
      aliases: [...models],
      context: { tokens: 1048576, url: 'https://openrouter.ai/api/v1/models', checkedAt: '2026-12-04' }
    }],
    adapters: [{ ...route, models: [...models] }]
  };
}
