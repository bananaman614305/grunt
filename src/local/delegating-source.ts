import type { ModelRequest, Source, SourceError } from './source-contract.js';

/** Preserve adapter capabilities when adding a guard around dispatch. */
export class DelegatingSource implements Source {
  readonly acceptsRequest?: NonNullable<Source['acceptsRequest']>;
  private supportsFunctionToolsOverride?: boolean | undefined;
  private hasSupportsFunctionToolsOverride = false;
  private metadataOnlyMaintenanceOverride?: boolean | undefined;
  private hasMetadataOnlyMaintenanceOverride = false;

  constructor(readonly source: Source) {
    if (source.acceptsRequest) this.acceptsRequest = source.acceptsRequest.bind(source);
  }

  get id() { return this.source.id; }
  get supportsFunctionTools() { return this.hasSupportsFunctionToolsOverride ? this.supportsFunctionToolsOverride : this.source.supportsFunctionTools; }
  set supportsFunctionTools(value: boolean | undefined) { this.supportsFunctionToolsOverride = value; this.hasSupportsFunctionToolsOverride = true; }
  get supportsMultiTurnHistory() { return this.source.supportsMultiTurnHistory; }
  canResumeSession(request: ModelRequest) { return this.source.canResumeSession?.(request) ?? false; }
  get metadataOnlyMaintenance() { return this.hasMetadataOnlyMaintenanceOverride ? this.metadataOnlyMaintenanceOverride : this.source.metadataOnlyMaintenance; }
  set metadataOnlyMaintenance(value: boolean | undefined) { this.metadataOnlyMaintenanceOverride = value; this.hasMetadataOnlyMaintenanceOverride = true; }
  get inferenceOnly() { return this.source.inferenceOnly ?? false; }
  get classifiesAbortError() { return this.source.classifiesAbortError; }
  get reportsOutput() { return this.source.reportsOutput ?? false; }
  get reportsProgress() { return this.source.reportsProgress ?? false; }
  get respectQuotaCooldown() { return this.source.respectQuotaCooldown; }
  get sharedQuotaKey() { return this.source.sharedQuotaKey?.bind(this.source); }
  get availabilityTimeoutMs() { return this.source.availabilityTimeoutMs; }
  get slowUpstream() { return this.source.slowUpstream; }
  get acceptanceTimeoutMs() { return this.source.acceptanceTimeoutMs; }
  get maxRequestBytes() { return this.source.maxRequestBytes; }
  get maxInputTokens() { return this.source.maxInputTokens; }
  accountRefused() { return this.source.accountRefused?.() ?? false; }
  accountParked() { return this.source.accountParked?.(); }
  signInRejected() { return this.source.signInRejected?.() ?? false; }
  refusalRecorded() { return this.source.refusalRecorded?.() ?? false; }
  refusalDeadline() { return this.source.refusalDeadline?.(); }
  hasConfiguredAccess() { return this.source.hasConfiguredAccess?.() ?? Promise.resolve(false); }
  signupBackedOff() { return this.source.signupBackedOff?.() ?? Promise.resolve(false); }

  available(signal?: AbortSignal) {
    signal?.throwIfAborted();
    return this.source.available(signal);
  }
  localLimit() { return this.source.localLimit?.(); }
  quotaWindow() { return this.source.quotaWindow?.(); }
  quotaObserved() { return this.source.quotaObserved?.(); }
  sellerQuota() { return this.source.sellerQuota?.(); }
  failed(error: SourceError) { this.source.failed?.(error); }

  complete(request: ModelRequest, signal: AbortSignal, output?: () => void, beforeNativeWork?: () => void) {
    signal.throwIfAborted();
    return this.source.complete(request, signal, output, beforeNativeWork);
  }

  async close() { await this.source.close?.(); }
}
