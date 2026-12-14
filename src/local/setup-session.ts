import { hasOwnerMode, openPrivateFile, writeAtomicPrivateFileUnlocked } from './private-file.js';
import { constants } from 'node:fs';
import { mkdir, lstat, readdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { knownAdapters } from '../registry.js';

const prefix = '.setup-session-';
const ttl = 90000;
const heartbeat = 15000;
const claimName = /^\.setup-session-(\d+)-([a-f0-9-]{36})$/;
const sourceId = /^[a-z][a-z0-9-]{0,63}$/;
interface Claim { path: string; id: string; pid: number }
interface State { version: 1; id: string; pid: number; expires: number; owned: string[]; pending: string[]; verifying: string[]; anonymousKilo?: true; background?: true; kiloAccount?: true }
export interface SetupSessionState { owned: ReadonlySet<string>; pending: ReadonlySet<string>; verifying: ReadonlySet<string>; anonymousKilo?: true; background?: true; kiloAccount?: true }
export interface SetupSessionReleaseOptions {
  /**
   * Optional per-attempt cancellation signal checked inside the serialized
   * release queue and immediately before `state.json` is atomically published.
   */
  signal?: AbortSignal;
  /**
   * Invoked synchronously as soon as `state.json` is atomically renamed so the
   * caller records publication before any concurrent `session.close()` or abort.
   */
  onPublished?: () => void;
  /**
   * Optional atomic admission guard invoked inside the serialized release write
   * right before `state.json` is atomically published. Must call `publish()`
   * only when the verified credential and its rejection state are safe to admit
   * and return `true`; returning `false` leaves the lease held without failing
   * the session.
   */
  commit?: (publish: () => Promise<boolean>) => Promise<boolean>;
}

export interface SetupSession {
  readonly signal: AbortSignal;
  claim?(id: string): Promise<void>;
  verify(id: string): Promise<void>;
  hold(id: string): Promise<void>;
  release(id: string, options?: SetupSessionReleaseOptions): Promise<boolean | void>;
  useKiloAccount(): Promise<void>;
  close(): Promise<void>;
}
const unavailable = () => new Error('Cannot coordinate provider setup safely; finish the existing setup or rerun usegrunt setup');
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; } }
async function privateDirectory(path: string) {
  const stat = await lstat(path);
  return stat.isDirectory() && !stat.isSymbolicLink() && hasOwnerMode(stat, 0o700);
}
async function claims(directory: string) {
  if (!await privateDirectory(directory)) throw unavailable();
  const result: Claim[] = [];
  for (const name of await readdir(directory)) {
    const match = claimName.exec(name);
    if (!match) continue;
    const pid = Number(match[1]), path = join(directory, name);
    if (!Number.isSafeInteger(pid) || pid < 1 || !alive(pid)) continue;
    try { if (await privateDirectory(path)) result.push({ path, id: match[2]!, pid }); }
    catch { /* A completed setup may remove its own directory concurrently. */ }
  }
  return result;
}
async function readState(claim: Claim, allowExpired = false): Promise<State | undefined> {
  let file;
  try {
    file = await openPrivateFile(join(claim.path, 'state.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0o600) || stat.size > 32768) return;
    const state = JSON.parse(await file.readFile('utf8')) as Partial<State>;
    if (state.version !== 1 || state.id !== claim.id || state.pid !== claim.pid || typeof state.expires !== 'number'
      || !Number.isFinite(state.expires) || (!allowExpired && state.expires <= Date.now()) || state.expires > Date.now() + ttl + 60000
      || !Array.isArray(state.owned) || state.owned.length > 100 || state.owned.some(id => typeof id !== 'string' || !sourceId.test(id))
      || new Set(state.owned).size !== state.owned.length || !Array.isArray(state.pending)
      || state.pending.some(id => typeof id !== 'string' || !state.owned!.includes(id)) || new Set(state.pending).size !== state.pending.length
      || !Array.isArray(state.verifying) || state.verifying.some(id => typeof id !== 'string' || !state.pending!.includes(id))
      || new Set(state.verifying).size !== state.verifying.length) return;
    return state as State;
  } catch { return; }
  finally { await file?.close(); }
}
async function blockingClaim(claim: Claim) {
  const state = await readState(claim, true);
  if (state) return state.expires > Date.now();
  // Protect the atomic mkdir -> initial snapshot handshake. Old partial claims
  // cannot block a new installer indefinitely, including after PID reuse.
  try { return Date.now() - (await lstat(claim.path)).mtimeMs < ttl; }
  catch { return false; }
}

// The Kilo route that passed setup verification. It outlives the setup session
// so routing keeps using the verified anonymous route instead of an older grant.
const kiloRouteFile = (directory: string) => join(directory, 'kilo-route.json');
export async function readKiloRoute(directory: string): Promise<'anonymous' | 'account'> {
  let file;
  try {
    file = await openPrivateFile(kiloRouteFile(directory), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || !hasOwnerMode(stat, 0, 0) || stat.size > 1024) return 'account';
    return (JSON.parse(await file.readFile('utf8')) as { route?: unknown }).route === 'anonymous' ? 'anonymous' : 'account';
  } catch { return 'account'; }
  finally { await file?.close(); }
}
async function writeKiloRoute(directory: string, anonymous: boolean) {
  if (!anonymous) { await rm(kiloRouteFile(directory), { force: true }); return; }
  await writeAtomicPrivateFileUnlocked(kiloRouteFile(directory), JSON.stringify({ route: 'anonymous' }));
}

/**
 * No credentials are stored here. Dead or expired owners never block routing.
 * A missing directory means no session; an unsafe one throws.
 */
export async function readSetupSession(directory: string): Promise<SetupSessionState | undefined> {
  let active: Claim[];
  try { active = await claims(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const states = await Promise.all(active.map(claim => readState(claim, true)));
  // An active initializing/corrupt claim has no trustworthy provider subset.
  // Hold provisioning and dispatch conservatively until its owner repairs or
  // aborts, rather than treating unsafe IO as permission to duplicate signup.
  for (let i = 0; i < active.length; i++) if (!states[i] && await blockingClaim(active[i]!)) {
    const all = new Set(knownAdapters);
    return { owned: all, pending: all, verifying: new Set() };
  }
  const valid = states.filter((state): state is State => state !== undefined && state.expires > Date.now());
  if (!valid.length) return;
  return {
    owned: new Set(valid.flatMap(state => state.owned)), pending: new Set(valid.flatMap(state => state.pending)),
    verifying: new Set(valid.flatMap(state => state.verifying)),
    ...(valid.some(state => state.anonymousKilo === true && state.owned.includes('kilo')) ? { anonymousKilo: true as const } : {}),
    ...(valid.every(state => state.background === true) ? { background: true as const } : {}),
    ...(valid.some(state => state.kiloAccount === true && state.owned.includes('kilo')) ? { kiloAccount: true as const } : {})
  };
}

/** Claim before starting the daemon. Keep this owner alive while later signups run. */
export async function beginSetupSession(directory: string, ids: readonly string[], options: { anonymousKilo?: boolean; background?: boolean } = {}): Promise<SetupSession> {
  if (ids.length > 100 || ids.some(id => !sourceId.test(id)) || new Set(ids).size !== ids.length) throw unavailable();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!await privateDirectory(directory)) throw unavailable();
  const id = randomUUID(), pid = process.pid, path = join(directory, `${prefix}${pid}-${id}`), claim = { id, pid, path };
  await mkdir(path, { mode: 0o700 });
  // Every contender creates its unique claim before scanning. At most one can
  // observe no other live claim; rejected contenders remove only their own.
  try {
    for (const peer of await claims(directory)) if (peer.id !== id && await blockingClaim(peer)) throw unavailable();
  } catch (error) { await rm(path, { recursive: true, force: true }); throw error; }
  const owned = new Set(ids), pending = new Set(ids), verifying = new Set<string>(), controller = new AbortController();
  const background = options.background === true;
  let anonymousKilo = options.anonymousKilo === true && owned.has('kilo');
  let kiloRouteExplicit = !background;
  let closed = false, initialized = false, failure: Error | undefined, tail: Promise<void> = Promise.resolve();
  let expires = Date.now() + ttl;
  let timer: ReturnType<typeof setInterval> | undefined, expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const fail = () => {
    failure ??= unavailable();
    controller.abort(failure);
    if (timer) clearInterval(timer);
    timer = undefined;
    if (expiryTimer) clearTimeout(expiryTimer);
  };
  const armExpiry = () => {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = setTimeout(fail, Math.max(0, expires - Date.now())); expiryTimer.unref();
  };
  armExpiry();
  const assertOwner = async () => {
    if (closed || controller.signal.aborted || expires <= Date.now() || !await privateDirectory(path)) throw unavailable();
    if (initialized) {
      const state = await readState(claim, true);
      if (!state || state.expires !== expires) throw unavailable();
    }
    // A committed newer owner means this one has lost authority. Initializing
    // peers will reject our current valid claim, so they cannot evict us.
    for (const peer of await claims(directory)) if (peer.id !== id && await readState(peer)) throw unavailable();
    if (controller.signal.aborted || expires <= Date.now()) throw unavailable();
  };
  const invalidCall = Symbol('invalidCall');
  const persist = (options?: {
    signal?: AbortSignal | undefined;
    onPublished?: (() => void) | undefined;
    prepare?: () => {
      owned: ReadonlySet<string>;
      pending: ReadonlySet<string>;
      verifying: ReadonlySet<string>;
      anonymousKilo: boolean;
      kiloRouteExplicit: boolean;
      apply: () => void;
    } | null;
    commit?: (publish: () => Promise<boolean>) => Promise<boolean>;
  }): Promise<boolean> => {
    const work = tail.then(async () => {
      if (closed || options?.signal?.aborted) return false;
      await assertOwner();
      const transition = options?.prepare ? options.prepare() : undefined;
      if (transition === null) return false;
      if (options?.signal?.aborted) return false;
      const targetOwned = transition?.owned ?? owned;
      const targetPending = transition?.pending ?? pending;
      const targetVerifying = transition?.verifying ?? verifying;
      const targetAnonymousKilo = transition?.anonymousKilo ?? anonymousKilo;
      const targetKiloRouteExplicit = transition?.kiloRouteExplicit ?? kiloRouteExplicit;
      const nextExpiry = Date.now() + ttl;
      const state: State = { version: 1, id, pid, expires: nextExpiry, owned: [...targetOwned],
        pending: [...targetPending], verifying: [...targetVerifying],
        ...(targetAnonymousKilo ? { anonymousKilo: true } : {}),
        ...(background ? { background: true } : {}),
        ...(background && targetKiloRouteExplicit && !targetAnonymousKilo ? { kiloAccount: true } : {}) };
      const publish = async (): Promise<boolean> => {
        if (options?.signal?.aborted) return false;
        const published = await writeAtomicPrivateFileUnlocked(join(path, 'state.json'), JSON.stringify(state), {
          createDirectory: false,
          // Stage first, then recheck right before rename: slow IO must not
          // resurrect a lease after its TTL, watchdog abort, or caller cancel.
          beforeRename: async () => {
            if (options?.signal?.aborted) return false;
            await assertOwner();
            return !options?.signal?.aborted;
          },
          // Publication occurs at rename. Notify the caller immediately so a
          // concurrent session.close() or abort cannot roll back a committed release.
          onRenamed: options?.onPublished
        });
        if (!published) return false;
        expires = nextExpiry; initialized = true;
        transition?.apply();
        if (!closed && !controller.signal.aborted) armExpiry();
        if (controller.signal.aborted || expires <= Date.now()) {
          if (options?.onPublished) return true;
          throw unavailable();
        }
        return true;
      };
      if (options?.commit) {
        return await options.commit(publish);
      }
      return await publish();
    }).catch(error => {
      if (error === invalidCall) throw unavailable();
      fail();
      throw failure!;
    });
    tail = work.then(() => {}, () => {});
    return work;
  };
  try { await persist(); }
  catch (error) { closed = true; fail(); await rm(path, { recursive: true, force: true }); throw error; }
  timer = setInterval(() => { void persist().catch(() => {}); }, heartbeat); timer.unref();
  const claimSource = async (source: string) => {
    if (closed || controller.signal.aborted || !sourceId.test(source)) throw unavailable();
    await persist({
      prepare: () => {
        if (!owned.has(source) && owned.size >= 100) throw invalidCall;
        const nextOwned = new Set(owned);
        const nextPending = new Set(pending);
        const nextVerifying = new Set(verifying);
        nextOwned.add(source);
        nextPending.add(source);
        nextVerifying.delete(source);
        return {
          owned: nextOwned,
          pending: nextPending,
          verifying: nextVerifying,
          anonymousKilo,
          kiloRouteExplicit,
          apply: () => {
            owned.add(source);
            pending.add(source);
            verifying.delete(source);
          }
        };
      }
    });
  };
  const update = async (source: string, state: 'verify' | 'hold' | 'release', releaseOptions?: SetupSessionReleaseOptions): Promise<boolean> => {
    if (closed || controller.signal.aborted) throw unavailable();
    let routeAnonymous = anonymousKilo;
    let routeExplicit = kiloRouteExplicit;
    const admitted = await persist({
      signal: state === 'release' ? releaseOptions?.signal : undefined,
      onPublished: state === 'release' ? releaseOptions?.onPublished : undefined,
      prepare: () => {
        if (!owned.has(source)) throw invalidCall;
        const nextPending = new Set(pending);
        const nextVerifying = new Set(verifying);
        if (state === 'release') {
          nextPending.delete(source);
          nextVerifying.delete(source);
        } else {
          nextPending.add(source);
          if (state === 'verify') nextVerifying.add(source);
          else nextVerifying.delete(source);
        }
        routeAnonymous = anonymousKilo;
        routeExplicit = kiloRouteExplicit;
        return {
          owned,
          pending: nextPending,
          verifying: nextVerifying,
          anonymousKilo,
          kiloRouteExplicit,
          apply: () => {
            if (state === 'release') {
              pending.delete(source);
              verifying.delete(source);
            } else {
              pending.add(source);
              if (state === 'verify') verifying.add(source);
              else verifying.delete(source);
            }
          }
        };
      },
      ...(state === 'release' && releaseOptions?.commit ? { commit: releaseOptions.commit } : {})
    });
    // Kilo passed verification on the session's current route; keep that route.
    if (admitted && state === 'release' && source === 'kilo' && routeExplicit) await writeKiloRoute(directory, routeAnonymous);
    return admitted;
  };
  return {
    signal: controller.signal,
    claim: claimSource,
    verify: async source => { await update(source, 'verify'); },
    hold: async source => { await update(source, 'hold'); },
    release: (source, releaseOptions) => update(source, 'release', releaseOptions),
    async useKiloAccount() {
      await persist({
        prepare: () => {
          const changed = anonymousKilo || (background && !kiloRouteExplicit);
          if (!changed) return null;
          return {
            owned,
            pending,
            verifying,
            anonymousKilo: false,
            kiloRouteExplicit: true,
            apply: () => {
              kiloRouteExplicit = true;
              anonymousKilo = false;
            }
          };
        }
      });
    },
    async close() {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (expiryTimer) clearTimeout(expiryTimer);
      controller.abort(new Error('Provider setup session ended'));
      await tail;
      await rm(path, { recursive: true, force: true });
    }
  };
}
