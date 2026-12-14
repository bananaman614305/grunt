import { DelegatingSource } from './delegating-source.js';
import { admittedModels, hasStaleContextRecheck, scoutRetired } from '../registry.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';
import type { Registry } from '../registry.js';

// Guard dispatch with the current publication, including explicit selections.
export class RegistrySource extends DelegatingSource {
  constructor(source: Source, private registry: () => Registry, private allowUnregistered = false) { super(source); }
  private listed() {
    const registry = this.registry();
    const adapter = registry.adapters.find(entry => entry.id === this.id);
    if (!adapter) return this.allowUnregistered && !registry.retired?.includes(this.id);
    if (scoutRetired(adapter)) return false;
    // Catalog-backed routes fetch live offers and served context before gating inference.
    if (!adapter.model && !adapter.models) return true;
    return admittedModels(adapter, registry).length > 0 || hasStaleContextRecheck(adapter, registry);
  }
  async available(signal?: AbortSignal) { return this.listed() && await super.available(signal); }
  async healthCheck(signal?: AbortSignal) {
    return this.listed() && await (this.source.healthCheck?.(signal) ?? super.available(signal));
  }
  complete(request: ModelRequest, signal: AbortSignal, output?: () => void, beforeNativeWork?: () => void) {
    signal.throwIfAborted();
    if (!this.listed()) throw new SourceError('refused', `${this.id} is not in the current adapter registry`);
    return super.complete(request, signal, output, beforeNativeWork);
  }
}
