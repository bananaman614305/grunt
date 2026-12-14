import { AsyncLocalStorage } from 'node:async_hooks';
import { SourceError, preventReplay } from './source-contract.js';

// Per-request and per-attempt incremental text streaming context. Only adapters
// that have verified the upstream HTTP 200 and model identity call emitStreamText;
// tool-call arguments stay buffered until guardToolCalls validates them.
export type StreamTextObserver = (source: string, text: string, kind?: 'text' | 'reasoning') => boolean | void;

interface AttemptStreamContext {
  source: string;
  replyId: symbol;
  observer: StreamTextObserver;
  emitted: boolean;
  active: boolean;
  leadingWhitespace?: string;
  reasoning?: string;
}

const streamObserverStorage = new AsyncLocalStorage<StreamTextObserver>();
const attemptStreamStorage = new AsyncLocalStorage<AttemptStreamContext>();
interface RoutingAttemptHooks {
  commit(): boolean;
  progress?(): void;
  accepted(): void;
  // Runs right before the provider is invoked; throws when the request's deadline has passed.
  dispatch?(): void;
  // The provider attempt failed (after or before acceptance), before any health write.
  failed?(error: unknown): void;
  // The provider started work that may have side effects.
  nativeWork?(): void;
  // Per-attempt pre-acceptance cap when eligible backup routes exist.
  preAcceptanceCapMs?: number;
  // Called by the provider watchdog when it enforces preAcceptanceCapMs itself.
  claimPreAcceptance?(): void;
  // Returns true while the pre-acceptance cap still applies (uncommitted and a backup remains eligible).
  shouldPreAcceptanceTimeout?(): boolean;
}
const routingAttemptProgress = new AsyncLocalStorage<RoutingAttemptHooks>();

export function withStreamTextObserver<T>(observer: StreamTextObserver, work: () => T): T {
  return streamObserverStorage.run(observer, work);
}

export function withStreamTextGate<T>(
  gate: (() => boolean) | { allow: () => boolean; commit: () => boolean },
  work: () => T
): T {
  const current = streamObserverStorage.getStore();
  if (!current) return work();
  const allow = typeof gate === 'function' ? gate : gate.allow;
  const commit = typeof gate === 'function' ? gate : gate.commit;
  return streamObserverStorage.run((id, text, kind) => {
    if (!allow()) return false;
    const accepted = kind === undefined ? current(id, text) : current(id, text, kind);
    if (accepted === false) return false;
    return commit();
  }, work);
}

export function emitStreamText(text: string): boolean {
  if (!text) return false;
  const attempt = attemptStreamStorage.getStore();
  if (!attempt?.active) return false;
  // Whitespace alone must not commit the stream before the reply can be validated.
  if (attempt.leadingWhitespace !== undefined) {
    if (!text.trim()) {
      attempt.leadingWhitespace += text;
      return false;
    }
    text = attempt.leadingWhitespace + text;
    delete attempt.leadingWhitespace;
  }
  if (attempt.observer(attempt.source, text) === false) return false;
  attempt.emitted = true;
  return true;
}

// Buffer reasoning deltas before visible text commits the stream so failover on
// reasoning-only stalls or empty answers stays replay-safe with zero leakage.
export function emitStreamReasoning(text: string): boolean {
  if (!text) return false;
  const attempt = attemptStreamStorage.getStore();
  if (!attempt?.active) return false;
  if (!attempt.emitted) {
    attempt.reasoning = (attempt.reasoning ?? '') + text;
    return false;
  }
  return attempt.observer(attempt.source, text, 'reasoning') !== false;
}

export function takeBufferedStreamReasoning(): string {
  const attempt = attemptStreamStorage.getStore();
  if (!attempt?.reasoning) return '';
  const buffered = attempt.reasoning;
  attempt.reasoning = '';
  return buffered;
}

export function currentStreamReplyId(): symbol | undefined {
  return attemptStreamStorage.getStore()?.replyId;
}

export function resetUncommittedStreamReply(): void {
  const attempt = attemptStreamStorage.getStore();
  if (attempt?.active && !attempt.emitted) {
    attempt.replyId = Symbol(attempt.source);
    attempt.leadingWhitespace = '';
    attempt.reasoning = '';
  }
}

export function hasEmittedStreamText(): boolean {
  return attemptStreamStorage.getStore()?.emitted === true;
}

export async function withAttemptStream<T>(source: string, work: () => Promise<T>): Promise<T> {
  const observer = streamObserverStorage.getStore();
  if (!observer) return work();
  const attempt: AttemptStreamContext = { source, replyId: Symbol(source), observer, emitted: false, active: true, leadingWhitespace: '' };
  try {
    return await attemptStreamStorage.run(attempt, work);
  } catch (error) {
    if (attempt.emitted && !(error instanceof Error && error.name === 'AbortError')
      && !(error instanceof SourceError && error.code === 'cancelled')) {
      throw preventReplay(error, 'Stream failed after output started');
    }
    throw error;
  } finally {
    attempt.active = false;
  }
}

export function withRoutingAttemptProgress<T>(hooks: RoutingAttemptHooks, work: () => T): T {
  return routingAttemptProgress.run(hooks, work);
}

export const acceptRoutingCompletion = () => routingAttemptProgress.getStore()?.commit() ?? true;
export const routingOutputProgress = () => routingAttemptProgress.getStore()?.progress;
export const routingAcceptance = () => routingAttemptProgress.getStore()?.accepted;
export const routingAttemptHooks = () => routingAttemptProgress.getStore();

type VerifiedCredentialRecorder = (id: string, version: string) => void;
const verifiedCredentialStorage = new AsyncLocalStorage<VerifiedCredentialRecorder>();

/**
 * Captures the secret-free credential version digest actually dispatched by a
 * provider during a verification request, forwarding to any enclosing capture.
 */
export function withVerifiedCredentialCapture<T>(
  onCapture: VerifiedCredentialRecorder,
  work: () => T,
  options?: { forward?: boolean }
): T {
  const parent = options?.forward === false ? undefined : verifiedCredentialStorage.getStore();
  return verifiedCredentialStorage.run((id, version) => {
    onCapture(id, version);
    parent?.(id, version);
  }, work);
}

export function recordVerifiedCredential(id: string, version: string): void {
  verifiedCredentialStorage.getStore()?.(id, version);
}
