import { setupFailureReason } from './setup-failure.js';

export type SignupAttemptStatus = 'reused' | 'opened' | 'owner_action' | 'failed' | 'cancelled';
export type SignupAttemptStage = 'preflight' | 'acquire' | 'verify' | 'commit';
export interface SignupAttemptResult {
  id: string;
  status: SignupAttemptStatus;
  reused: boolean;
  stage: SignupAttemptStage;
  reason?: string;
  /** Internal rollback handle; callers must not serialize this outcome. */
  rollback?: (error?: unknown) => Promise<void>;
}
export interface SignupAttemptAcquired {
  reused?: boolean;
  rollback?: (error?: unknown) => Promise<void>;
}
export interface SignupAttemptSession {
  signal: AbortSignal;
  verify(id: string): Promise<void>;
  release(id: string): Promise<void>;
  hold(id: string): Promise<void>;
}
export interface SignupAttemptAcquisition {
  markReused(): void;
  registerRollback(rollback: () => Promise<void>): void;
}
export interface SignupAttemptOptions {
  id: string;
  acquire(context: SignupAttemptAcquisition): Promise<SignupAttemptAcquired | void>;
  verify?: () => Promise<void>;
  session?: SignupAttemptSession;
  signal?: AbortSignal;
  cancel?: (id: string) => Promise<void>;
  preflight?: () => Promise<void>;
  deferCommit?: boolean;
}

const abortError = (error: unknown) => error instanceof Error && error.name === 'AbortError'
  || error instanceof Error && error.message.toLowerCase().includes('cancel');
function ownerAction(error: unknown, reason: string) {
  const text = error instanceof Error ? error.message : '';
  return /captcha|human verification|passkey|approval required|needs .* login/i.test(`${reason} ${text}`);
}

/** Owns one provider's acquisition, optional verification, and lease cleanup. */
export async function runSignupAttempt(options: SignupAttemptOptions): Promise<SignupAttemptResult> {
  let stage: SignupAttemptStage = 'preflight';
  let reused = false;
  let rollback: ((error?: unknown) => Promise<void>) | undefined;
  try {
    await options.preflight?.();
    options.signal?.throwIfAborted();
    options.session?.signal.throwIfAborted();
    stage = 'acquire';
    const acquired = await options.acquire({
      markReused: () => { reused = true; rollback = undefined; },
      registerRollback: action => { if (!reused) rollback = action; }
    });
    reused ||= acquired?.reused === true;
    if (!reused && acquired?.rollback) rollback = acquired.rollback;
    options.signal?.throwIfAborted();
    options.session?.signal.throwIfAborted();
    if (options.verify) {
      stage = 'verify';
      if (options.session) await options.session.verify(options.id);
      await options.verify();
      options.signal?.throwIfAborted();
      options.session?.signal.throwIfAborted();
    }
    if (options.deferCommit) return { id: options.id, status: reused ? 'reused' : 'opened', reused, stage: 'acquire', ...(rollback ? { rollback } : {}) };
    stage = 'commit';
    await options.session?.release(options.id);
    rollback = undefined;
    return { id: options.id, status: reused ? 'reused' : 'opened', reused, stage };
  } catch (error) {
    const safeLocalReason = error instanceof Error && ['key test failed', 'setup failed', 'free offer is retired', 'data sharing disabled', 'needs human verification', 'Unsupported vetted adapter. Run: usegrunt --help'].includes(error.message)
      ? error.message : undefined;
    const reason = safeLocalReason ?? setupFailureReason(error);
    const cancelled = options.signal?.aborted || options.session?.signal.aborted || abortError(error);
    const needsOwner = ownerAction(error, reason);
    const status: SignupAttemptStatus = cancelled ? 'cancelled' : needsOwner ? 'owner_action' : 'failed';
    if (!reused) await rollback?.(error).catch(() => {});
    if (stage === 'acquire' || stage === 'verify') await options.cancel?.(options.id).catch(() => {});
    if (options.session && !options.session.signal.aborted) await options.session.hold(options.id).catch(() => {});
    return { id: options.id, status, reused, stage, reason: needsOwner && reason === 'setup failed' ? 'owner action required' : reason };
  }
}
