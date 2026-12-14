import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gruntEnv } from '../brand.js';
import { beginSetupSession } from './setup-session.js';
import { setupFallbacks } from './fallback-setup.js';
import type { SignupAttemptOptions, SignupAttemptResult } from './signup-attempt.js';
import { BROWSER_CONCURRENCY, SETUP_CONCURRENCY } from './parallel.js';
import { BrowserSquire } from './setup.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import { setupFailureReason } from './setup-failure.js';
import { toolCapable } from './source-contract.js';
import type { ErrorCode, ModelRequest, ProviderFailureCause, Source } from './source-contract.js';
import { LOW_QUOTA_RATIO, isQuotaLow } from './quota-policy.js';
import type { Adapter, Registry } from '../registry.js';

export { LOW_QUOTA_RATIO, isQuotaLow };

const exec = promisify(execFile);
const RUN_TIMEOUT_MS = 10 * 60000;
function parsePositiveInt(value: string | undefined): number | undefined {
  if (value === undefined || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}
// Warm reserve target: healthy, unexhausted coding routes kept open in background.
export const RESERVE_CODING_ROUTES = 4;
// Backwards-compatible alias for the default reserve target (GRUNT_MAX_OPEN_ROUTES overrides it).
export const MAX_OPEN_ROUTES = RESERVE_CODING_ROUTES;
// Below the reserve target, a route leaving the open set starts a pass at once.
export const LOW_OPEN_ROUTES = RESERVE_CODING_ROUTES;
// Cooldown for hot-path demand checks after finding zero eligible non-failed candidates.
export const DEMAND_EMPTY_DEBOUNCE_MS = 30_000;

// Coding routes with client-owned tools that accept ordinary private requests.
export function isCodingRoute(source: Source, cwd: string, adapter: Adapter | undefined): boolean {
  if (!adapter || !toolCapable(source)) return false;
  if (!source.acceptsRequest) return true;
  const sample: ModelRequest = {
    model: 'grunt',
    cwd,
    messages: [{ role: 'user', content: '' }],
    tools: [{ type: 'function', function: { name: 'check', parameters: { type: 'object' } } }],
    stream: false
  };
  return source.acceptsRequest(sample);
}

export interface RecoveryRouteState {
  failureCause?: ProviderFailureCause | undefined;
  errorCode?: ErrorCode | undefined;
  routable?: boolean | undefined;
}

// The warm reserve target counts only ordinary coding routes that are not
// banned/refused, auth-invalid, retired, or already exhausted/near-depleted (< 20% remaining).
export function countsTowardRecovery(
  source: Source,
  cwd: string,
  adapter: Adapter | undefined,
  state?: RecoveryRouteState
): boolean {
  if (source.accountRefused?.() || source.refusalRecorded?.()) return false;
  if (state?.routable === false) return false;
  if (state?.failureCause === 'banned' || state?.failureCause === 'auth_invalid' || state?.failureCause === 'offer_ended') return false;
  if (state?.errorCode === 'logged_out' || state?.errorCode === 'not_installed' || state?.errorCode === 'refused') return false;
  return isCodingRoute(source, cwd, adapter) && !isQuotaLow(source.quotaObserved?.());
}

export type RecoverySquire = NonNullable<Parameters<typeof setupFallbacks>[0]['squire']> & {
  connect?: () => Promise<void>;
  close: () => Promise<void>;
};

export interface RecoveryOptions {
  directory: string;
  // Routes worth opening that are not open now, best first.
  candidates: () => Promise<readonly string[]>;
  // How many healthy, unexhausted coding routes are open.
  open: () => Promise<number>;
  // Optional override for RESERVE_CODING_ROUTES / MAX_OPEN_ROUTES.
  maxOpenRoutes?: number;
  // Maximum concurrent background signups per pass (defaults to BROWSER_CONCURRENCY, capped at SETUP_CONCURRENCY).
  concurrency?: number;
  signupWeight?: (id: string) => number;
  eligible?: (id: string) => boolean;
  resignupEligible?: (id: string) => boolean;
  notify?: (line: string) => void;
  // The route this pass is signing up now, or undefined between signups.
  opening?: (id: string | undefined) => void;
  // Full set of routes this pass is currently signing up concurrently.
  openingChange?: (active: ReadonlySet<string>) => void;
  setup?: typeof setupFallbacks;
  createSquire?: (options: {
    directory: string;
    background: true;
    signal: AbortSignal;
    registry?: () => Registry;
    signedUp?: (id: string, ok: boolean) => void;
  }) => RecoverySquire;
  beginSession?: typeof beginSetupSession;
  verifyAttempt?: SignupAttemptOptions['verify'];
  // The synced registry; signup hints follow it.
  registry?: () => Registry;
  // Each finished background signup, for the registry's route feedback.
  signedUp?: (id: string, ok: boolean) => void;
  settled?: (id: string, reason: string | undefined) => void;
  now?: () => number;
  demandDebounceMs?: number;
}

type RecoveryMode = 'reserve' | 'demand' | 'exhausted';

// One pass over the registry's recommended routes (docs/router.md): run a bounded
// concurrent worker pool, best first, sharing one BrowserSquire per pass until
// the reserve target is met (or, on confirmed pool exhaustion, until at least one
// usable route opens or every eligible non-failed candidate has been tried). One
// pass runs at a time, and triggers during a pass join it.
export class SourceRecovery {
  private running: Promise<void> | undefined;
  private wakePass: (() => void) | undefined;
  private checkingDemand = false;
  private demandEmptyUntil = 0;
  private exhaustionEpoch = 0;
  private handledExhaustionEpoch = 0;
  private openedSinceExhaustion = 0;
  private readonly abort = new AbortController();
  private failed = new Set<string>();
  private failedSinceSync = new Set<string>();
  private ownerActionRequired = new Set<string>();
  private resignupQueue = new Set<string>();
  private activeResignups = new Set<string>();
  private activeOpenings = new Set<string>();
  private syncEpoch = 0;
  constructor(private options: RecoveryOptions) {}
  queuedResignups(): readonly string[] { return [...this.resignupQueue]; }
  ownerActionPending(): readonly string[] { return [...this.ownerActionRequired]; }
  clearOwnerAction(id?: string): void {
    if (id !== undefined) {
      this.ownerActionRequired.delete(id);
      this.failed.delete(id);
      this.failedSinceSync.delete(id);
    } else {
      for (const parked of this.ownerActionRequired) {
        this.failed.delete(parked);
        this.failedSinceSync.delete(parked);
      }
      this.ownerActionRequired.clear();
    }
    this.demandEmptyUntil = 0;
  }
  private hasReadyResignup(): boolean {
    for (const id of this.resignupQueue) {
      if (!this.failedSinceSync.has(id) && !this.ownerActionRequired.has(id)) return true;
    }
    return false;
  }
  /**
   * Queue one deduped background re-signup for a source whose saved key was
   * rejected. Runs on the existing background recovery loop without blocking requests.
   * Keeps the source pending through its attempt and retires it only after
   * verified installation; failed attempts stay queued for the next sync pass.
   */
  queueResignup(id: string): boolean {
    if (this.abort.signal.aborted || this.resignupQueue.has(id) || this.activeResignups.has(id)) return false;
    this.resignupQueue.add(id);
    this.failedSinceSync.delete(id);
    this.demandEmptyUntil = 0;
    this.start('demand');
    return true;
  }
  private reserveTarget(): number {
    return this.options.maxOpenRoutes !== undefined && Number.isInteger(this.options.maxOpenRoutes) && this.options.maxOpenRoutes > 0
      ? this.options.maxOpenRoutes : RESERVE_CODING_ROUTES;
  }
  private workerConcurrency(): number {
    if (this.options.concurrency !== undefined && Number.isInteger(this.options.concurrency) && this.options.concurrency > 0) {
      return Math.min(this.options.concurrency, SETUP_CONCURRENCY);
    }
    const fromEnv = parsePositiveInt(gruntEnv('BACKGROUND_SIGNUP_CONCURRENCY'));
    return fromEnv !== undefined ? Math.min(fromEnv, SETUP_CONCURRENCY) : BROWSER_CONCURRENCY;
  }
  private emitOpening(started?: string): void {
    this.options.openingChange?.(new Set(this.activeOpenings));
    if (started !== undefined) {
      this.options.opening?.(started);
    } else {
      const remaining = this.activeOpenings.values().next().value;
      this.options.opening?.(remaining);
    }
  }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private hasUnhandledExhaustion(): boolean {
    return this.exhaustionEpoch > this.handledExhaustionEpoch;
  }
  trigger(options?: { exhausted?: boolean }): void {
    this.start(options?.exhausted ? 'exhausted' : 'reserve');
  }
  // Real user request hit confirmed pool exhaustion: bypass the reserve cap and
  // keep trying eligible non-failed candidates until at least one new route opens.
  exhausted(): void { this.trigger({ exhausted: true }); }
  // After each registry sync: a full pass, and failed signups may be tried again.
  synced(): void {
    this.syncEpoch++;
    this.failedSinceSync.clear();
    this.demandEmptyUntil = 0;
    this.trigger();
  }
  // A route left the open set. Whenever healthy reserve is below the reserve
  // target, start a pass over candidates that have not failed since the last sync.
  async lowRoutes(): Promise<void> {
    if (this.running || this.checkingDemand || this.abort.signal.aborted) return;
    this.checkingDemand = true;
    try {
      if (await this.options.open() >= this.reserveTarget()) return;
      if (!(await this.eligible(true)).length) return;
      this.start('demand');
    } catch { return; }
    finally { this.checkingDemand = false; }
  }
  // Lightweight hot-path demand check (concurrency saturation or < 20% observed quota).
  // Deduplicates against in-flight checks/passes and debounces when no candidates remain.
  async demandCheck(): Promise<void> {
    if (this.running || this.checkingDemand || this.abort.signal.aborted) return;
    if (this.now() < this.demandEmptyUntil) return;
    this.checkingDemand = true;
    try {
      if (await this.options.open() >= this.reserveTarget()) return;
      if (!(await this.eligible(true)).length) {
        const debounce = this.options.demandDebounceMs ?? DEMAND_EMPTY_DEBOUNCE_MS;
        if (debounce > 0) this.demandEmptyUntil = this.now() + debounce;
        return;
      }
      this.start('demand');
    } catch { return; }
    finally { this.checkingDemand = false; }
  }
  private start(mode: RecoveryMode): void {
    if (mode === 'exhausted') {
      this.exhaustionEpoch++;
      this.openedSinceExhaustion = 0;
      this.wakePass?.();
    }
    if (this.running || this.abort.signal.aborted) return;
    this.launch(mode);
  }
  private launch(mode: RecoveryMode): void {
    this.running = this.recover(mode).catch(error => {
      console.error(`grunt recovery stopped: ${error instanceof Error ? error.message : 'unknown error'}`);
    }).finally(() => {
      this.running = undefined;
      if ((this.hasUnhandledExhaustion() || this.hasReadyResignup()) && !this.abort.signal.aborted) {
        this.launch(this.hasUnhandledExhaustion() ? 'exhausted' : 'demand');
      }
    });
  }
  private async eligible(skipFailedSinceSync: boolean): Promise<string[]> {
    const candidates = [...await this.options.candidates()].filter(id =>
      !this.ownerActionRequired.has(id)
      && this.options.signupWeight?.(id) !== 0
      && (!skipFailedSinceSync || !this.failedSinceSync.has(id))
    );
    const extraPolicies = this.options.registry ? registryDataSharingPolicies(this.options.registry()) : [];
    return candidates.filter(id => dataSharingAccepted(id, extraPolicies) && (!skipFailedSinceSync || !this.options.eligible || this.options.eligible(id)));
  }
  async close(): Promise<void> {
    this.abort.abort();
    await this.running;
  }
  private async recover(mode: RecoveryMode): Promise<void> {
    const notify = this.options.notify ?? console.error;
    const passEpoch = mode === 'exhausted' ? this.exhaustionEpoch : 0;
    const passSyncEpoch = this.syncEpoch;
    const passResignups = [...this.resignupQueue].filter(id => !this.failedSinceSync.has(id));
    const deferPendingResignups = () => {
      if (this.syncEpoch !== passSyncEpoch) return;
      for (const id of passResignups) {
        if (this.resignupQueue.has(id)) this.failedSinceSync.add(id);
      }
    };
    const session = await (this.options.beginSession ?? beginSetupSession)(this.options.directory, [], { background: true }).catch(() => undefined);
    if (!session) {
      deferPendingResignups();
      if (passEpoch > this.handledExhaustionEpoch) this.handledExhaustionEpoch = passEpoch;
      return;
    }
    const signal = AbortSignal.any([this.abort.signal, session.signal]);
    let failed = false;
    let sharedSquire: RecoverySquire | undefined;
    try {
      signal.throwIfAborted();
      const skipFailedSinceSync = mode !== 'reserve';
      const extraPolicies = this.options.registry ? registryDataSharingPolicies(this.options.registry()) : [];
      const canResignup = (id: string) =>
        dataSharingAccepted(id, extraPolicies)
        && (this.options.resignupEligible
          ? this.options.resignupEligible(id)
          : (this.options.signupWeight?.(id) !== 0 && (!this.options.eligible || this.options.eligible(id))));
      const queuedEligible: string[] = [];
      for (const id of [...this.resignupQueue]) {
        if (!canResignup(id)) {
          this.resignupQueue.delete(id);
          continue;
        }
        if (this.ownerActionRequired.has(id)) continue;
        if (skipFailedSinceSync && this.failedSinceSync.has(id)) continue;
        queuedEligible.push(id);
      }
      const queuedSet = new Set(queuedEligible);
      const eligible = await this.eligible(skipFailedSinceSync);
      if (!skipFailedSinceSync) this.failed = new Set([...this.failed].filter(id => eligible.includes(id)));
      const ordered = [
        ...queuedEligible,
        ...eligible.filter(id => !queuedSet.has(id) && !this.failed.has(id)),
        ...[...this.failed].filter(id => eligible.includes(id) && !queuedSet.has(id))
      ];
      const reserveTarget = this.reserveTarget();
      const concurrency = this.workerConcurrency();
      let attempts = 0;
      let stoppedEarly = false;
      let opened = false;
      let nextIndex = 0;
      let inFlight = 0;
      let inFlightReserve = 0;
      let settleEpoch = 0;
      let stateVersion = 0;
      let passDone = false;
      const needsExhaustionOpen = () => this.hasUnhandledExhaustion() && this.openedSinceExhaustion === 0;

      const waiters: (() => void)[] = [];
      const wakeWaiters = () => {
        stateVersion++;
        while (waiters.length) waiters.shift()!();
      };
      this.wakePass = wakeWaiters;
      const waitForStateChange = (sinceVersion: number) => new Promise<void>(resolve => {
        if (signal.aborted || passDone || stateVersion !== sinceVersion) { resolve(); return; }
        const onAbort = () => {
          const index = waiters.indexOf(wake);
          if (index !== -1) waiters.splice(index, 1);
          resolve();
        };
        const wake = () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        };
        waiters.push(wake);
        signal.addEventListener('abort', onAbort, { once: true });
      });

      const shouldUseSharedSquire = !this.options.setup || Boolean(this.options.createSquire);
      let sharedConnect: Promise<void> | undefined;
      const ensureSquire = (): RecoverySquire | undefined => {
        if (!shouldUseSharedSquire) return undefined;
        if (!sharedSquire) {
          const squireOptions = {
            directory: this.options.directory,
            background: true as const,
            signal,
            ...(this.options.registry ? { registry: this.options.registry } : {}),
            ...(this.options.signedUp ? { signedUp: this.options.signedUp } : {})
          };
          sharedSquire = this.options.createSquire
            ? this.options.createSquire(squireOptions)
            : new BrowserSquire(squireOptions);
        }
        return sharedSquire;
      };
      const connectSquire = (squire: RecoverySquire) => {
        if (!squire.connect) return Promise.resolve();
        return sharedConnect ??= squire.connect().catch(error => {
          sharedConnect = undefined;
          throw error;
        });
      };

      type Claim =
        | {
            kind: 'run';
            id: string;
            replaceKey: boolean;
            countedReserve: boolean;
            attemptSyncEpoch: number;
            getResult: () => SignupAttemptResult | undefined;
            getLegacyReason: () => string | undefined;
            isLegacyReused: () => boolean;
            outcomePromise: Promise<{ unavailable: string[] }>;
          }
        | { kind: 'wait'; version: number }
        | { kind: 'stop' };

      let claimChain: Promise<void> = Promise.resolve();
      const withClaimLock = <T>(fn: () => Promise<T>): Promise<T> => {
        const prev = claimChain;
        let release!: () => void;
        claimChain = new Promise<void>(resolve => { release = resolve; });
        return prev.then(fn).finally(() => { release(); });
      };

      const claimNext = (): Promise<Claim> => withClaimLock(async (): Promise<Claim> => {
        while (true) {
          if (passDone) return { kind: 'stop' };
          if (signal.aborted) {
            stoppedEarly = true;
            passDone = true;
            wakeWaiters();
            return { kind: 'stop' };
          }
          if (nextIndex >= ordered.length) return { kind: 'stop' };
          const id = ordered[nextIndex]!;
          const replaceKey = queuedSet.has(id);
          const countedReserve = !replaceKey;
          if (!needsExhaustionOpen() && !replaceKey) {
            if (attempts >= reserveTarget) {
              if (inFlight === 0) {
                stoppedEarly = true;
                passDone = true;
                wakeWaiters();
                return { kind: 'stop' };
              }
              return { kind: 'wait', version: stateVersion };
            }
            const settleBefore = settleEpoch;
            const openCount = await this.options.open();
            if (signal.aborted) {
              stoppedEarly = true;
              passDone = true;
              wakeWaiters();
              return { kind: 'stop' };
            }
            // If any worker settled while open() was running, recheck against a fresh count.
            if (settleEpoch !== settleBefore) continue;
            // Re-check exhaustion after awaiting open() so an exhausted() arriving during the await is preserved.
            if (!needsExhaustionOpen()) {
              if (openCount + inFlightReserve >= reserveTarget) {
                if (inFlight === 0) {
                  stoppedEarly = true;
                  passDone = true;
                  wakeWaiters();
                  return { kind: 'stop' };
                }
                return { kind: 'wait', version: stateVersion };
              }
            }
          }
          signal.throwIfAborted();
          if (this.ownerActionRequired.has(id)) {
            nextIndex++;
            continue;
          }
          if (!replaceKey && (this.options.signupWeight?.(id) === 0 || (this.options.eligible && !this.options.eligible(id)))) {
            nextIndex++;
            continue;
          }
          if (replaceKey && this.options.resignupEligible && !this.options.resignupEligible(id)) {
            this.resignupQueue.delete(id);
            nextIndex++;
            continue;
          }
          nextIndex++;
          attempts++;
          inFlight++;
          if (countedReserve) inFlightReserve++;
          if (replaceKey) this.activeResignups.add(id);
          const attemptSyncEpoch = this.syncEpoch;
          let attemptResult: SignupAttemptResult | undefined;
          let legacyReason: string | undefined;
          let legacyReused = false;
          let setupPromise: Promise<{ unavailable: string[] }>;
          try {
            notify(`grunt routes: opening ${id}`);
            this.activeOpenings.add(id);
            this.emitOpening(id);
            const squire = ensureSquire();
            setupPromise = Promise.resolve((this.options.setup ?? setupFallbacks)({
              directory: this.options.directory, adapters: [id], background: true, acquire: true,
              session,
              claimLease: true,
              ...(this.options.verifyAttempt ? { verifyAttempt: this.options.verifyAttempt } : {}),
              ...(squire ? { squire, ...(squire.connect ? { connect: () => connectSquire(squire) } : {}) } : {}),
              ...(id === 'kilo' && replaceKey ? { kiloAccount: true } : {}),
              notify, signal,
              onAttemptResult: result => { if (result.id === id) attemptResult = result; },
              onSettled: (_id, available, failure) => { if (!available) legacyReason = failure; },
              onAccessReused: () => { legacyReused = true; },
              ...(this.options.registry ? { registry: this.options.registry } : {}),
              ...(this.options.signedUp ? { signedUp: this.options.signedUp } : {}),
              run: async (binary, args, interactive) => {
                if (interactive) throw new Error(`${binary} needs an interactive terminal; run usegrunt setup`);
                await exec(binary, args, { timeout: RUN_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, signal });
              },
            }));
          } catch (error) {
            setupPromise = Promise.reject(error);
          }
          const outcomePromise = setupPromise.catch(error => {
            legacyReason ??= setupFailureReason(error);
            return { unavailable: [id] };
          }).finally(() => {
            if (replaceKey) this.activeResignups.delete(id);
            this.activeOpenings.delete(id);
            this.emitOpening();
          });
          return {
            kind: 'run',
            id,
            replaceKey,
            countedReserve,
            attemptSyncEpoch,
            getResult: () => attemptResult,
            getLegacyReason: () => legacyReason,
            isLegacyReused: () => legacyReused,
            outcomePromise
          };
        }
      });

      const workerCount = Math.min(concurrency, ordered.length);
      const workers = Array.from({ length: workerCount }, async () => {
        try {
          while (true) {
            const claim = await claimNext();
            if (claim.kind === 'stop') return;
            if (claim.kind === 'wait') {
              await waitForStateChange(claim.version);
              continue;
            }
            const { id, replaceKey, countedReserve, attemptSyncEpoch, getResult, getLegacyReason, isLegacyReused, outcomePromise } = claim;
            try {
              const outcome = await outcomePromise;
              const typedResult: SignupAttemptResult = getResult() ?? (
                signal.aborted
                  ? { id, status: 'cancelled', reused: false, reason: 'cancelled', stage: 'acquire' }
                  : outcome.unavailable.includes(id)
                    ? { id, status: 'failed', reused: false, reason: getLegacyReason() ?? 'setup failed', stage: 'acquire' }
                    : { id, status: isLegacyReused() ? 'reused' : 'opened', reused: isLegacyReused(), stage: 'commit' }
              );
              const succeeded = typedResult.status === 'reused' || typedResult.status === 'opened';
              const failure = succeeded
                ? undefined
                : (typedResult.reason ?? (typedResult.status === 'owner_action' ? 'owner action required' : typedResult.status === 'cancelled' ? 'cancelled' : 'setup failed'));
              if (!signal.aborted && typedResult.status !== 'cancelled') this.options.settled?.(id, failure);
              this.failed.delete(id);
              this.failedSinceSync.delete(id);
              if (!succeeded) {
                this.failed.add(id);
                if (this.syncEpoch === attemptSyncEpoch) this.failedSinceSync.add(id);
                if (typedResult.status === 'owner_action') this.ownerActionRequired.add(id);
              } else if (!signal.aborted) {
                this.ownerActionRequired.delete(id);
                this.resignupQueue.delete(id);
                if (typedResult.status === 'reused') attempts--;
                else {
                  opened = true;
                  this.openedSinceExhaustion++;
                  if (this.hasUnhandledExhaustion()) this.handledExhaustionEpoch = this.exhaustionEpoch;
                }
              }
              // A durable, fixed-text outcome per opening (setupFailureReason never copies upstream text).
              if (!signal.aborted && typedResult.status !== 'cancelled') {
                const outcomeText = typedResult.status === 'owner_action'
                  ? `needs owner action (${failure})`
                  : !succeeded
                    ? `not opened (${failure})`
                    : typedResult.status === 'reused'
                      ? 'existing access reused'
                      : 'opened';
                notify(`grunt routes: ${id} ${outcomeText}`);
              }
            } finally {
              if (replaceKey) this.activeResignups.delete(id);
              if (this.activeOpenings.delete(id)) this.emitOpening();
              settleEpoch++;
              inFlight--;
              if (countedReserve) inFlightReserve--;
              wakeWaiters();
            }
          }
        } catch (error) {
          passDone = true;
          wakeWaiters();
          throw error;
        }
      });
      const settledWorkers = await Promise.allSettled(workers);
      const workerFailure = settledWorkers.find(result => result.status === 'rejected');
      if (workerFailure?.status === 'rejected') throw workerFailure.reason;
      if (!opened && !stoppedEarly && !signal.aborted) notify('grunt routes: no unopened providers left');
      if (!stoppedEarly && passEpoch > this.handledExhaustionEpoch) {
        this.handledExhaustionEpoch = passEpoch;
      }
    } catch (error) {
      failed = true;
      if (!this.abort.signal.aborted) deferPendingResignups();
      throw error;
    } finally {
      this.wakePass = undefined;
      if (sharedSquire) await sharedSquire.close().catch(() => {});
      if (session.signal.aborted && !this.abort.signal.aborted) deferPendingResignups();
      if (signal.aborted) this.handledExhaustionEpoch = this.exhaustionEpoch;
      else if (failed && passEpoch > this.handledExhaustionEpoch) this.handledExhaustionEpoch = passEpoch;
      await session.close();
    }
  }
}
