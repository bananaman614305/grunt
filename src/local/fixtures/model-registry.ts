import { bundledRegistry } from '../../registry.js';
import type { Registry } from '../../registry.js';

// A test publication admits these exact aliases for one installed adapter.
export function registryWithPool(id: string, models: readonly string[]): Registry {
  const adapter = bundledRegistry.adapters.find(entry => entry.id === id);
  if (!adapter) throw new Error(`Unknown fixture provider ${id}`);
  return {
    ...bundledRegistry,
    modelFamilies: [{ family: 'Test models', aliases: [...models] }],
    adapters: [{ ...adapter, models: [...models] }]
  };
}
