import { DelegatingSource } from './delegating-source.js';
import type { Registry } from '../registry.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest, Source } from './source-contract.js';

export class ConsentSource extends DelegatingSource {
  private registry: (() => Registry) | undefined;
  constructor(source: Source, registry?: () => Registry) {
    super(source);
    this.registry = registry;
  }
  private approved() {
    return dataSharingAccepted(this.id, this.registry && registryDataSharingPolicies(this.registry()));
  }
  async available(signal?: AbortSignal) { return this.approved() && await super.available(signal); }
  async healthCheck(signal?: AbortSignal) {
    if (!this.approved()) return false;
    signal?.throwIfAborted();
    return await (this.source.healthCheck?.(signal) ?? super.available(signal));
  }
  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void, beforeNativeWork?: () => void) {
    signal.throwIfAborted();
    if (!this.approved()) throw new SourceError('refused', `${this.id} data sharing is not approved; rerun usegrunt setup`);
    return super.complete(request, signal, output, beforeNativeWork);
  }
}
