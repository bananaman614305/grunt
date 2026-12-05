import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { beginSetupSession } from './setup-session.js';
import { setupFallbacks } from './fallback-setup.js';
import { dataSharingAccepted, registryDataSharingPolicies } from './data-sharing.js';
import { setupFailureReason } from './setup-failure.js';
import { toolCapable } from './source-contract.js';
import type { ErrorCode, ModelRequest, ProviderFailureCause, Source } from './source-contract.js';
import { LOW_QUOTA_RATIO, isQuotaLow } from './quota-policy.js';
import type { SignupAgent } from './signup-mcp.js';
import type { Adapter, Registry } from '../registry.js';

export { LOW_QUOTA_RATIO, isQuotaLow };

const exec = promisify(execFile);
const RUN_TIMEOUT_MS = 10 * 60000;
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

export interface RecoveryOptions {
  directory: string;
  // Routes worth opening that are not open now, best first.
  candidates: () => Promise<readonly string[]>;
  // How many healthy, unexhausted coding routes are open.
  open: () => Promise<number>;
  // Optional override for RESERVE_CODING_ROUTES / MAX_OPEN_ROUTES.
  maxOpenRoutes?: number;
  signupWeight?: (id: string) => number;
  eligible?: (id: string) => boolean;
  resignupEligible?: (id: string) => boolean;
  // Signup driver selection follows docs/router.md.
  driver?: () => Promise<SignupAgent | undefined>;
  notify?: (line: string) => void;
  // The route this pass is signing up now, or undefined between signups.
  opening?: (id: string | undefined) => void;
  setup?: typeof setupFallbacks;
  beginSession?: typeof beginSetupSession;
  // The synced registry; signup hints follow it.
  registry?: () => Registry;
  // Each finished background signup, for the registry's route feedback.
  signedUp?: (id: string, ok: boolean) => void;
  settled?: (id: string, reason: string | undefined) => void;
  now?: () => number;
  demandDebounceMs?: number;
}

type RecoveryMode = 'reserve' | 'demand' | 'exhausted';

// One greedy pass over the registry's recommended routes (docs/router.md): sign
// up one at a time, best first, until the reserve target is met (or, on
// confirmed pool exhaustion, until at least one usable route opens or every eligible
// non-failed candidate has been tried). One pass runs at a time, and triggers during
// a pass join it.
export class SourceRecovery {
  private running: Promise<void> | undefined;
  private checkingDemand = false;
  private demandEmptyUntil = 0;
  private exhaustionEpoch = 0;
  private handledExhaustionEpoch = 0;
  private openedSinceExhaustion = 0;
  private readonly abort = new AbortController();
  private failed = new Set<string>();
  private failedSinceSync = new Set<string>();
  private resignupQueue = new Set<string>();
  private activeResignup: string | undefined;
  private syncEpoch = 0;
  constructor(private options: RecoveryOptions) {}
  queuedResignups(): readonly string[] { return [...this.resignupQueue]; }
  private hasReadyResignup(): boolean {
    for (const id of this.resignupQueue) {
      if (!this.failedSinceSync.has(id)) return true;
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
    if (this.abort.signal.aborted || this.resignupQueue.has(id) || this.activeResignup === id) return false;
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
    const candidates = [...await this.options.candidates()].filter(id => this.options.signupWeight?.(id) !== 0 && (!skipFailedSinceSync || !this.failedSinceSync.has(id)));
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
    const session = await (this.options.beginSession ?? beginSetupSession)(this.options.directory, []).catch(() => undefined);
    if (!session) {
      deferPendingResignups();
      if (passEpoch > this.handledExhaustionEpoch) this.handledExhaustionEpoch = passEpoch;
      return;
    }
    const signal = AbortSignal.any([this.abort.signal, session.signal]);
    let failed = false;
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
      let attempts = 0;
      let stoppedEarly = false;
      let opened = false;
      const needsExhaustionOpen = () => this.hasUnhandledExhaustion() && this.openedSinceExhaustion === 0;
      for (const id of ordered) {
        if (signal.aborted) { stoppedEarly = true; break; }
        const replaceKey = queuedSet.has(id);
        if (!needsExhaustionOpen() && !replaceKey) {
          if (attempts >= reserveTarget) {
            stoppedEarly = true;
            break;
          }
          const openCount = await this.options.open();
          if (signal.aborted) { stoppedEarly = true; break; }
          // Re-check exhaustion after awaiting open() so an exhausted() arriving during the await is preserved.
          if (openCount >= reserveTarget && !needsExhaustionOpen()) {
            stoppedEarly = true;
            break;
          }
        }
        // Re-checked per signup: the first route that opens drives the rest.
        const agent = await this.options.driver?.();
        signal.throwIfAborted();
        if (!replaceKey && (this.options.signupWeight?.(id) === 0 || this.options.eligible && !this.options.eligible(id))) continue;
        if (replaceKey && this.options.resignupEligible && !this.options.resignupEligible(id)) {
          this.resignupQueue.delete(id);
          continue;
        }
        attempts++;
        const attemptSyncEpoch = this.syncEpoch;
        if (replaceKey) this.activeResignup = id;
        notify(`grunt routes: opening ${id}${agent ? ' with the fallback operator' : ''}`);
        this.options.opening?.(id);
        let reason: string | undefined;
        let reused = false;
        const outcome = await (this.options.setup ?? setupFallbacks)({
          directory: this.options.directory, adapters: [id], background: true, acquire: true,
          ...(id === 'kilo' && replaceKey ? { kiloAccount: true } : {}),
          notify, signal,
          onSettled: (_id, available, failure) => { if (!available) reason = failure; },
          onAccessReused: () => { reused = true; },
          ...(agent ? { agent } : {}), ...(this.options.registry ? { registry: this.options.registry } : {}),
          ...(this.options.signedUp ? { signedUp: this.options.signedUp } : {}),
          run: async (binary, args, interactive) => {
            if (interactive) throw new Error(`${binary} needs an interactive terminal; run usegrunt setup`);
            await exec(binary, args, { timeout: RUN_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024, signal });
          },
        }).catch(error => {
          reason ??= setupFailureReason(error);
          return { unavailable: [id] };
        }).finally(() => {
          if (this.activeResignup === id) this.activeResignup = undefined;
          this.options.opening?.(undefined);
        });
        const failure = outcome.unavailable.includes(id) ? reason ?? 'setup failed' : undefined;
        if (!signal.aborted) this.options.settled?.(id, failure);
        this.failed.delete(id);
        this.failedSinceSync.delete(id);
        if (failure !== undefined) {
          this.failed.add(id);
          if (this.syncEpoch === attemptSyncEpoch) this.failedSinceSync.add(id);
        } else if (!signal.aborted) {
          this.resignupQueue.delete(id);
          if (reused) attempts--;
          else {
            opened = true;
            this.openedSinceExhaustion++;
            if (this.hasUnhandledExhaustion()) this.handledExhaustionEpoch = this.exhaustionEpoch;
          }
        }
        // A durable, fixed-text outcome per opening (setupFailureReason never copies upstream text).
        if (!signal.aborted) {
          const result = failure !== undefined ? `not opened (${failure})` : reused ? 'existing access reused' : 'opened';
          notify(`grunt routes: ${id} ${result}`);
        }
      }
      if (!opened && !stoppedEarly && !signal.aborted) notify('grunt routes: no unopened providers left');
      if (!stoppedEarly && passEpoch > this.handledExhaustionEpoch) {
        this.handledExhaustionEpoch = passEpoch;
      }
    } catch (error) {
      failed = true;
      if (!this.abort.signal.aborted) deferPendingResignups();
      throw error;
    } finally {
      if (session.signal.aborted && !this.abort.signal.aborted) deferPendingResignups();
      if (signal.aborted) this.handledExhaustionEpoch = this.exhaustionEpoch;
      else if (failed && passEpoch > this.handledExhaustionEpoch) this.handledExhaustionEpoch = passEpoch;
      await session.close();
    }
  }
}
