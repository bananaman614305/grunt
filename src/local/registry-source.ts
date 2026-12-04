import { DelegatingSource } from './delegating-source.js';
import { admittedModels, scoutRetired } from '../registry.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';
import type { Registry } from '../registry.js';

// Guard dispatch with the current publication, including explicit selections.
export class RegistrySource extends DelegatingSource {
  constructor(source: Source, private registry: () => Registry) { super(source); }
  private listed() {
    const registry = this.registry();
    const adapter = registry.adapters.find(entry => entry.id === this.id);
    return adapter !== undefined && !scoutRetired(adapter) && admittedModels(adapter, registry).length > 0;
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
