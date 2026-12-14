import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { recordVerifiedCredential, withVerifiedCredentialCapture } from './attempt-context.js';
import { hasOwnerMode, readPrivateFileSnapshotUnlocked } from './private-file.js';
import { spawn } from 'node:child_process';
import { constants, existsSync } from 'node:fs';
import { access, lstat, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { configRoot, gruntEnv } from '../brand.js';
import type { Registry } from '../registry.js';
import { dataSharingAccepted } from './data-sharing.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { FREE_API_PROVIDERS, FreeApi } from './free-api.js';
import { providerLiveness } from './provider-liveness.js';
import { createActivityTimeout } from './http-transport.js';
import { noteLiveOffers, noteServedContext } from '../model-gate.js';
import { preferredLiveModel } from './model-catalog.js';
import { nousQuotaDelay, readQuotaError } from './quota-timing.js';
import { SourceError } from './source-contract.js';
import type { FreeApiGrant } from './free-api.js';
import type { ModelRequest, Source } from './source-contract.js';

const origin = 'https://inference-api.nousresearch.com';
export const NOUS_FREE_MODEL = FREE_API_PROVIDERS.nous.model;
const completionURL = `${origin}/v1/chat/completions`;
const authFilename = 'auth.json';
const bridgeLimit = 10 * 1024 * 1024;
export const nousFreeAccountPolicy = String.raw`
def zero(value):
    return type(value) in (int, float) and value == 0

def free_account(payload):
    access = payload.get("paid_service_access")
    if not isinstance(access, dict):
        return False
    if any(access.get(key) is not False for key in ("allowed", "paid_access", "active_subscription_is_paid")):
        return False
    if not zero(payload.get("purchased_credits_remaining")):
        return False
    if any(not zero(access.get(key)) for key in ("subscription_credits_remaining", "purchased_credits_remaining", "total_usable_credits")):
        return False
    if access.get("subscription_monthly_charge") is not None and not zero(access["subscription_monthly_charge"]):
        return False
    subscription = payload.get("subscription")
    if subscription is None:
        return access.get("has_active_subscription") is False
    return (isinstance(subscription, dict)
            and str(subscription.get("plan", "")).strip().lower() == "free"
            and all(subscription.get(key) is None or zero(subscription[key])
                    for key in ("monthly_charge", "monthly_credits", "credits_remaining", "rollover_credits")))
`;
const hermesBridge = String.raw`
import asyncio
import contextlib
import hashlib
import inspect
import json
import logging
import os
import re
import sys

os.umask(0o077)
logging.disable(logging.CRITICAL)
real_stdout = sys.stdout
stream_started = False
body_limit = ${bridgeLimit}

${nousFreeAccountPolicy}

portal = "https://portal.nousresearch.com"
reset_headers = ("x-ratelimit-reset-requests-1h", "x-ratelimit-reset-requests")
reset_fields = ("resets_in_seconds", "resets_at", "reset_at", "retry_after")

def quota_fields(value):
    if not isinstance(value, dict):
        return {}
    def numeric_or_iso(val):
        return (type(val) in (int, float) and 0 <= val <= 1e12) or (isinstance(val, str) and re.fullmatch(r"[0-9.TZ:+-]{1,64}", val))
    return {key: value[key] for key in reset_fields if key in value and numeric_or_iso(value[key])}

async def read_quota(response):
    body = bytearray()
    async for chunk in response.content.iter_chunked(8192):
        body.extend(chunk)
        if len(body) > 8192:
            return {}
    try:
        value = json.loads(body)
        if isinstance(value, dict):
            return {**quota_fields(value), "error": quota_fields(value.get("error"))}
    except (ValueError, UnicodeError):
        pass
    return {}

def has_expected_portal():
    state = get_provider_auth_state("nous") or {}
    return str(state.get("portal_base_url", "")).rstrip("/") == portal

def looks_like_url(text):
    return text.startswith("http://") or text.startswith("https://")

def extract_auth_bearer(headers):
    if not headers:
        return None
    items = headers.items() if hasattr(headers, "items") else headers
    try:
        for key, value in items:
            if isinstance(key, str) and key.lower() == "authorization" and isinstance(value, str):
                text = value.strip()
                if text.lower().startswith("bearer "):
                    token = text[7:].strip()
                    if token:
                        return token
    except TypeError:
        return None
    return None

def extract_bearer_value(value, seen=None):
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text or looks_like_url(text):
            return None
        if text.lower().startswith("bearer "):
            text = text[7:].strip()
        return text or None
    if seen is None:
        seen = set()
    obj_id = id(value)
    if obj_id in seen:
        return None
    seen.add(obj_id)
    if isinstance(value, dict):
        header_token = extract_auth_bearer(value)
        if header_token:
            return header_token
        for key in ("bearer_token", "api_key", "token", "access_token", "agent_key", "bearer"):
            found = extract_bearer_value(value.get(key), seen)
            if found:
                return found
        return extract_bearer_value(value.get("headers"), seen)
    if isinstance(value, (tuple, list)):
        for item in value:
            found = extract_bearer_value(item, seen)
            if found:
                return found
        return None
    for attr in ("bearer_token", "api_key", "token", "access_token", "agent_key", "bearer", "headers"):
        if hasattr(value, attr):
            found = extract_bearer_value(getattr(value, attr), seen)
            if found:
                return found
    return None

def is_upstream_inference_url(url, session=None):
    text = str(url or "")
    if text == "http://localhost/v1/chat/completions":
        return False
    if text.startswith(portal + "/api/oauth/"):
        return False
    connector = getattr(session, "_connector", None) or getattr(session, "connector", None)
    if connector is not None and isinstance(connector, UnixConnector):
        return False
    return text.startswith("http://") or text.startswith("https://")

def bearer_digest(token):
    return "nous:bearer:" + hashlib.sha256(token.encode("utf-8")).hexdigest()

def instrument_nous_adapter(adapter, on_bearer):
    for method_name in ("get_credential", "get_retry_credential", "resolve_credentials", "prepare_request", "build_headers", "get_headers"):
        orig = getattr(adapter, method_name, None)
        if not callable(orig):
            continue
        if inspect.iscoroutinefunction(orig):
            async def _async_wrap(*args, __orig=orig, **kwargs):
                res = await __orig(*args, **kwargs)
                token = extract_bearer_value(res)
                if token:
                    on_bearer(token)
                return res
            setattr(adapter, method_name, _async_wrap)
        else:
            def _sync_wrap(*args, __orig=orig, **kwargs):
                res = __orig(*args, **kwargs)
                if inspect.isawaitable(res):
                    async def _await_wrap():
                        awaited = await res
                        token = extract_bearer_value(awaited)
                        if token:
                            on_bearer(token)
                        return awaited
                    return _await_wrap()
                token = extract_bearer_value(res)
                if token:
                    on_bearer(token)
                return res
            setattr(adapter, method_name, _sync_wrap)

class _TrackedResponseCM:
    def __init__(self, cm, bearer, on_ok):
        self._cm = cm
        self._bearer = bearer
        self._on_ok = on_ok
    async def __aenter__(self):
        resp = await self._cm.__aenter__()
        if getattr(resp, "status", 500) < 300 and self._bearer:
            self._on_ok(self._bearer)
        return resp
    async def __aexit__(self, *args):
        return await self._cm.__aexit__(*args)

def install_upstream_bearer_hook(session_cls, on_ok):
    orig_internal = getattr(session_cls, "_request", None)
    if callable(orig_internal):
        async def _tracked_internal(self, method, str_or_url, *args, **kwargs):
            resp = await orig_internal(self, method, str_or_url, *args, **kwargs)
            if is_upstream_inference_url(str_or_url, self) and getattr(resp, "status", 500) < 300:
                bearer = (
                    extract_auth_bearer(kwargs.get("headers"))
                    or extract_auth_bearer(getattr(self, "headers", None))
                    or extract_auth_bearer(getattr(self, "_default_headers", None))
                )
                if bearer:
                    on_ok(bearer)
            return resp
        setattr(session_cls, "_request", _tracked_internal)
        return
    for name in ("request", "post"):
        orig = getattr(session_cls, name, None)
        if not callable(orig):
            continue
        def _tracked_cm(self, *args, __orig=orig, __name=name, **kwargs):
            url = args[1] if __name == "request" and len(args) > 1 else (args[0] if args else kwargs.get("url"))
            cm = __orig(self, *args, **kwargs)
            if is_upstream_inference_url(url, self):
                bearer = extract_auth_bearer(kwargs.get("headers")) or extract_auth_bearer(getattr(self, "headers", None))
                return _TrackedResponseCM(cm, bearer, on_ok)
            return cm
        setattr(session_cls, name, _tracked_cm)

async def verify_account():
    if not has_expected_portal():
        return False
    bearer = resolve_nous_access_token(timeout_seconds=10)
    if not bearer or not has_expected_portal():
        return False
    async with ClientSession(timeout=ClientTimeout(total=8)) as client:
        async with client.get(portal + "/api/oauth/account",
                              headers={"Authorization": "Bearer " + bearer, "Accept": "application/json"},
                              allow_redirects=False) as response:
            return response.status == 200 and free_account(await response.json())

def write_result(result):
    print(json.dumps(result), file=real_stdout, flush=True)

async def write_stream(response, result):
    global stream_started
    stream_started = True
    write_result({**result, "stream": True})
    size = 0
    async for chunk in response.content.iter_chunked(65536):
        size += len(chunk)
        if size > body_limit:
            raise ValueError("Oversized SSE body")
        real_stdout.buffer.write(chunk)
        real_stdout.buffer.flush()

async def request():
    mode = sys.argv[1]
    if not await verify_account():
        return {"status": 403}
    if mode == "check":
        return {"status": 200}
    data = sys.stdin.buffer.read(body_limit + 1)
    if len(data) > body_limit:
        return {"status": 413}
    payload = json.loads(data)
    if not isinstance(payload.get("model"), str) or type(payload.get("stream")) is not bool:
        return {"status": 403}
    path = sys.argv[2]
    upstream_ok_bearer = [None]
    adapter_bearer = [None]
    adapter = NousPortalAdapter()
    instrument_nous_adapter(adapter, lambda token: adapter_bearer.__setitem__(0, token))
    install_upstream_bearer_hook(ClientSession, lambda token: upstream_ok_bearer.__setitem__(0, token))
    runner = web.AppRunner(create_app(adapter), access_log=None)
    await runner.setup()
    try:
        await web.UnixSite(runner, path).start()
        async with ClientSession(connector=UnixConnector(path=path), timeout=ClientTimeout(total=None, sock_connect=30, sock_read=150)) as client:
            async with client.post("http://localhost/v1/chat/completions", data=data,
                                   headers={"Content-Type": "application/json"}, allow_redirects=False) as response:
                result = {"status": response.status}
                if response.ok:
                    used_bearer = upstream_ok_bearer[0] or adapter_bearer[0]
                    if used_bearer:
                        result["credentialVersion"] = bearer_digest(used_bearer)
                retry = response.headers.get("Retry-After")
                if retry:
                    result["retryAfter"] = retry
                if response.status == 429:
                    result["resets"] = {name: response.headers[name] for name in reset_headers
                                        if re.fullmatch(r"[0-9.]{1,32}", response.headers.get(name, ""))}
                    try:
                        result["body"] = await asyncio.wait_for(read_quota(response), timeout=1)
                    except asyncio.TimeoutError:
                        pass
                if response.ok and response.content_type == "text/event-stream":
                    await write_stream(response, result)
                    return
                if response.ok:
                    body = bytearray()
                    async for chunk in response.content.iter_chunked(65536):
                        body.extend(chunk)
                        if len(body) > body_limit:
                            return {"status": 502}
                    result["body"] = json.loads(body)
                return result
    finally:
        await runner.cleanup()

try:
    with contextlib.redirect_stdout(sys.stderr):
        from aiohttp import ClientSession, ClientTimeout, UnixConnector, web
        from hermes_cli.auth import get_provider_auth_state, resolve_nous_access_token
        from hermes_cli.proxy.adapters.nous_portal import NousPortalAdapter
        from hermes_cli.proxy.server import create_app

        result = asyncio.run(request())
    if result is not None:
        write_result(result)
except Exception:
    if stream_started:
        sys.exit(1)
    write_result({"status": 502})
`;

export function nousHermesPaths(directory: string, env = process.env) {
  const local = join(directory, 'nous-client');
  const installed = join(homedir(), '.hermes', 'hermes-agent');
  const root = gruntEnv('HERMES_ROOT', env) ?? (existsSync(local) || !existsSync(join(installed, 'hermes')) ? local : installed);
  if (!isAbsolute(root)) throw new Error('Hermes installation path must be absolute');
  const home = join(directory, 'nous-hermes');
  return {
    root, home, entry: join(root, 'hermes'), python: join(root, 'venv', 'bin', 'python'),
    env: {
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', PYTHONUNBUFFERED: '1',
      HERMES_HOME: home, HERMES_SHARED_AUTH_DIR: join(home, 'shared'),
      HERMES_PORTAL_BASE_URL: 'https://portal.nousresearch.com', NOUS_INFERENCE_BASE_URL: `${origin}/v1`
    }
  };
}

export function nousBearerVersion(token: string): string {
  return `nous:bearer:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

function parseExpiryMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric > 1e12 ? numeric : numeric * 1000;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function pickEffectiveNousBearer(record: Record<string, unknown>, now = Date.now()): string | undefined {
  // Matches Hermes auth_nous.py (_NousRuntimeResolve / _select_nous_invoke_jwt):
  // access_token is the authoritative invoke JWT and overrides any cached agent_key copy.
  if ('access_token' in record) {
    const accessToken = record.access_token;
    return typeof accessToken === 'string' && accessToken.trim()
      ? accessToken.trim()
      : undefined;
  }
  const candidates: Array<{ token: string; expired: boolean }> = [];
  for (const [tokenKey, expiryKey] of [
    ['agent_key', 'agent_key_expires_at'],
    ['api_key', 'expires_at'],
    ['token', 'expires_at']
  ] as const) {
    const raw = record[tokenKey];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const expiryMs = parseExpiryMs(record[expiryKey]);
    candidates.push({ token: raw.trim(), expired: expiryMs !== undefined && expiryMs <= now });
  }
  return (candidates.find(entry => !entry.expired) ?? candidates[0])?.token;
}

function extractStoredNousBearer(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const root = raw as Record<string, unknown>;
  const providers = root.providers && typeof root.providers === 'object' && !Array.isArray(root.providers)
    ? root.providers as Record<string, unknown>
    : undefined;
  const providerNous = providers?.nous && typeof providers.nous === 'object' && !Array.isArray(providers.nous)
    ? providers.nous as Record<string, unknown>
    : undefined;
  if (providerNous) {
    return pickEffectiveNousBearer(providerNous);
  }
  const systems = root.systems && typeof root.systems === 'object' && !Array.isArray(root.systems)
    ? root.systems as Record<string, unknown>
    : undefined;
  const legacyNous = systems?.nous_portal && typeof systems.nous_portal === 'object' && !Array.isArray(systems.nous_portal)
    ? systems.nous_portal as Record<string, unknown>
    : undefined;
  if (legacyNous) {
    return pickEffectiveNousBearer(legacyNous);
  }
  const pool = root.credential_pool && typeof root.credential_pool === 'object' && !Array.isArray(root.credential_pool)
    ? (root.credential_pool as Record<string, unknown>).nous
    : undefined;
  if (Array.isArray(pool)) {
    for (const entry of pool) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const fromPool = pickEffectiveNousBearer(entry as Record<string, unknown>);
        if (fromPool) return fromPool;
      }
    }
  }
  return pickEffectiveNousBearer(root);
}

export function nousCredentialPath(directory: string, env = process.env): string {
  return join(nousHermesPaths(directory, env).home, authFilename);
}

/**
 * Hermes's cross-process advisory lock file for `auth.json`
 * (`hermes_cli/auth_store_paths.py`: `store_lock_path(auth_path)` -> `auth.lock`).
 */
export function nousAuthStoreLockPath(directory: string, env = process.env): string {
  return join(nousHermesPaths(directory, env).home, 'auth.lock');
}

const hermesLockHelper = String.raw`
import errno
import os
import sys
import time
try:
    import fcntl
except ImportError:
    fcntl = None

lock_path = sys.argv[1]
deadline = time.monotonic() + float(sys.argv[2])
os.umask(0o077)
fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
try:
    if fcntl is not None:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except (BlockingIOError, OSError) as exc:
                if not isinstance(exc, BlockingIOError) and exc.errno not in (errno.EAGAIN, errno.EACCES):
                    raise
                if time.monotonic() >= deadline:
                    sys.exit(2)
                time.sleep(0.02)
    sys.stdout.write("LOCKED\n")
    sys.stdout.flush()
    sys.stdin.read()
finally:
    if fcntl is not None:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
    os.close(fd)
`;

/**
 * Holds Hermes's own `flock(LOCK_EX)` on `nous-hermes/auth.lock` across `work`
 * so credential verification and lease publication serialize with Hermes's
 * `_auth_store_lock` transactions and abort promptly on `signal`.
 */
export async function withNousAuthStoreLock<T>(
  directory: string,
  work: () => Promise<T>,
  options: { signal?: AbortSignal | undefined; env?: NodeJS.ProcessEnv | undefined; timeoutMs?: number | undefined } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  const paths = nousHermesPaths(directory, options.env);
  const home = await lstat(paths.home).catch(() => undefined);
  if (!home?.isDirectory() || home.isSymbolicLink() || !hasOwnerMode(home, 0o700)) {
    return work();
  }
  const lockPath = join(paths.home, 'auth.lock');
  const timeoutSeconds = String(Math.max(1, (options.timeoutMs ?? 15_000) / 1000));
  const candidates = [...new Set([
    'python3',
    '/usr/bin/python3',
    ...(await access(paths.python, constants.X_OK).then(() => [paths.python], () => []))
  ])];
  const runWithCandidate = async (binary: string): Promise<{ ok: true; result: T } | { ok: false; missing: true }> => {
    const child = spawn(binary, ['-I', '-c', hermesLockHelper, lockPath, timeoutSeconds], {
      stdio: ['pipe', 'pipe', 'ignore']
    });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    const closed = new Promise<number | null>(resolve => {
      child.once('close', resolve);
      child.once('error', () => resolve(null));
    });
    const stop = async () => {
      try { child.stdin.end(); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await closed;
    };
    let locked = false;
    try {
      const acquired = await new Promise<'locked' | 'enoent'>((resolveLock, rejectLock) => {
        let buffer = '';
        const cleanupListeners = () => {
          child.stdout.off('data', onData);
          child.off('close', onClose);
          child.off('error', onError);
          options.signal?.removeEventListener('abort', onAbort);
        };
        const onData = (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          if (buffer.includes('LOCKED\n')) {
            locked = true;
            cleanupListeners();
            resolveLock('locked');
          }
        };
        const onClose = (code: number | null) => {
          cleanupListeners();
          rejectLock(new Error(code === 2 ? 'Timed out waiting for Nous auth store lock' : 'Nous auth store lock helper exited unexpectedly'));
        };
        const onError = (error: NodeJS.ErrnoException) => {
          cleanupListeners();
          if (error.code === 'ENOENT') {
            resolveLock('enoent');
            return;
          }
          rejectLock(error);
        };
        const onAbort = () => {
          cleanupListeners();
          void stop();
          rejectLock(options.signal?.reason ?? new Error('Aborted'));
        };
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        child.stdout.on('data', onData);
        child.once('close', onClose);
        child.once('error', onError);
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (acquired === 'enoent') return { ok: false, missing: true };
      options.signal?.throwIfAborted();
      return { ok: true, result: await work() };
    } finally {
      if (locked) {
        try { child.stdin.end(); } catch { /* ignore */ }
        await closed;
      } else {
        await stop();
      }
    }
  };
  for (const binary of candidates) {
    const attempt = await runWithCandidate(binary);
    if (attempt.ok) return attempt.result;
  }
  throw new Error('Nous auth store lock helper could not locate python3');
}

export async function readNousCredentialVersion(directory: string, env = process.env): Promise<string | undefined> {
  try {
    const paths = nousHermesPaths(directory, env);
    const home = await lstat(paths.home);
    const authPath = join(paths.home, authFilename);
    const auth = await lstat(authPath);
    if (!home.isDirectory() || home.isSymbolicLink() || !hasOwnerMode(home, 0o700)
      || !auth.isFile() || auth.isSymbolicLink() || !hasOwnerMode(auth, 0o600)) {
      return undefined;
    }
    const raw = await readPrivateFileSnapshotUnlocked(authPath);
    if (!raw) return undefined;
    const bearer = extractStoredNousBearer(JSON.parse(raw.toString('utf8')));
    return bearer ? nousBearerVersion(bearer) : undefined;
  } catch { return undefined; }
}

const hermesCredentialStorage = new AsyncLocalStorage<(version: string) => void>();
const NOUS_HERMES_VERSION_PATTERN = /^nous:bearer:[a-f0-9]{64}$/;

export async function hasNousProfile(directory: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const paths = nousHermesPaths(directory, env);
    await access(paths.python, constants.X_OK);
    const home = await lstat(paths.home);
    const auth = await lstat(join(paths.home, authFilename));
    return home.isDirectory() && hasOwnerMode(home, 0o700)
      && auth.isFile() && hasOwnerMode(auth, 0o600);
  } catch { return false; }
}

async function makeHermesSocketDirectory() {
  const prefix = '/tmp/grunt-nous-';
  try { return await mkdtemp(prefix); }
  catch (error) {
    const fallback = join(tmpdir(), 'grunt-nous-');
    // macOS allows 103 bytes before the terminating NUL, including the generated suffix and socket name.
    if (fallback === prefix || !isAbsolute(fallback) || Buffer.byteLength(join(`${fallback}XXXXXX`, 'proxy')) > 103) throw error;
    return mkdtemp(fallback);
  }
}

async function hermesRequest(directory: string, mode: 'check' | 'complete', signal: AbortSignal, env?: NodeJS.ProcessEnv, body?: string): Promise<Response> {
  signal.throwIfAborted();
  const paths = nousHermesPaths(directory, env);
  const timer = createActivityTimeout(signal, new AbortController().signal, mode === 'check' ? 20_000 : 165_000);
  const deadline = timer.signal;
  const socketDirectory = mode === 'complete' ? await makeHermesSocketDirectory() : undefined;
  // The parent owns the socket directory so it can remove it even after killing Hermes.
  const release = async () => { timer.clear(); if (socketDirectory) await rm(socketDirectory, { recursive: true, force: true }).catch(() => {}); };
  let stop = release;
  const invalid = () => new Error('Hermes subscription proxy returned an invalid response');
  try {
    deadline.throwIfAborted();
    const args = ['-I', '-c', `import sys; sys.path.insert(0, ${JSON.stringify(paths.root)})\n${hermesBridge}`, mode];
    if (socketDirectory) args.push(join(socketDirectory, 'proxy'));
    const child = spawn(paths.python, args, {
      cwd: paths.root, env: paths.env, signal: deadline, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore']
    });
    // Spawn reports cancellation through 'error' and still emits 'close'.
    child.on('error', () => {});
    const closed = new Promise<number | null>(resolve => { child.once('close', resolve); }).finally(release);
    stop = async () => { child.kill('SIGKILL'); child.stdout.destroy(); await closed; };
    child.stdin.on('error', () => { /* The child may exit before consuming the request. */ });
    if (mode === 'complete') providerLiveness()?.awaitAcceptance();
    child.stdin.end(body);

    const stdout: AsyncIterator<Buffer> = child.stdout[Symbol.asyncIterator]();
    const read = async () => {
      deadline.throwIfAborted();
      const next = await stdout.next();
      deadline.throwIfAborted();
      if (!next.done) { timer.touch(); return next.value; }
      if (await closed !== 0) throw new Error('Hermes subscription proxy failed');
    };
    const header: Buffer[] = [];
    let headerBytes = 0;
    for (let chunk; (chunk = await read());) {
      const boundary = chunk.indexOf(10);
      const part = boundary === -1 ? chunk : chunk.subarray(0, boundary);
      headerBytes += part.length;
      if (headerBytes > bridgeLimit) throw invalid();
      header.push(part);
      if (boundary === -1) continue;
      const result: { status: number; body?: unknown; retryAfter?: string; resets?: Record<string, string>; stream?: boolean; credentialVersion?: unknown } =
        JSON.parse(Buffer.concat(header, headerBytes).toString('utf8'));
      if (!Number.isInteger(result.status) || result.status < 200 || result.status > 599) throw invalid();
      if (typeof result.credentialVersion === 'string' && NOUS_HERMES_VERSION_PATTERN.test(result.credentialVersion)) {
        hermesCredentialStorage.getStore()?.(result.credentialVersion);
      }
      const headers = new Headers(result.resets);
      if (result.retryAfter) headers.set('Retry-After', result.retryAfter);
      const response = { status: result.status, headers };
      const rest = chunk.subarray(boundary + 1);
      if (result.stream !== true) {
        if (rest.length || await read()) throw invalid();
        return result.body === undefined ? new Response(null, response) : Response.json(result.body, response);
      }
      if (mode !== 'complete' || result.status >= 300) throw invalid();
      if (result.status === 200) providerLiveness()?.accept();
      headers.set('content-type', 'text/event-stream');
      let pending = rest.length ? rest : undefined;
      let bodyBytes = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            deadline.throwIfAborted();
            const bytes = pending ?? await read();
            pending = undefined;
            if (!bytes) { controller.close(); return; }
            bodyBytes += bytes.length;
            if (bodyBytes > bridgeLimit) throw invalid();
            controller.enqueue(bytes);
          } catch (error) { controller.error(error); await stop(); }
        },
        cancel: stop
      });
      return new Response(stream, response);
    }
    throw invalid();
  } catch (error) { await stop(); throw error; }
}

export async function checkNousProfile(directory: string, signal: AbortSignal, env?: NodeJS.ProcessEnv): Promise<boolean> {
  if (!await hasNousProfile(directory, env)) return false;
  try { return (await hermesRequest(directory, 'check', signal, env)).ok; }
  catch { signal.throwIfAborted(); return false; }
}

type CatalogModel = {
  id?: unknown;
  context_length?: unknown;
  pricing?: unknown;
  supported_parameters?: unknown;
};

function isZero(value: unknown): boolean {
  return value === 0 || (typeof value === 'string' && /^0(?:\.0+)?$/.test(value));
}

function isFreeModel(model: CatalogModel): boolean {
  const pricing = model.pricing;
  if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) return false;
  const fields = pricing as Record<string, unknown>;
  return isZero(fields.prompt) && isZero(fields.completion) && Object.values(fields).every(isZero)
    && typeof model.context_length === 'number' && Number.isSafeInteger(model.context_length) && model.context_length >= 200_000
    && Array.isArray(model.supported_parameters) && model.supported_parameters.includes('tools');
}

export class Nous implements Source {
  readonly inferenceOnly = true;
  readonly reportsOutput = true;
  readonly reportsProgress = true;
  readonly id = 'nous';
  readonly supportsFunctionTools = true;
  private readonly shutdown = new AbortController();
  private readonly source: FreeApi;

  private readonly directory: string;
  constructor(private readonly options: { directory?: string; env?: NodeJS.ProcessEnv; loadGrant?: () => Promise<FreeApiGrant>; fetcher?: typeof fetch; registry?: () => Registry } = {}) {
    this.directory = options.directory ?? configRoot(options.env);
    this.source = new FreeApi('nous', {
      loadGrant: () => this.grant(),
      parseQuotaDelay: async response => nousQuotaDelay(response.headers, await readQuotaError(response)),
      fetcher: options.fetcher ?? (async (input, init) => {
        if (String(input) !== completionURL || init?.method !== 'POST' || typeof init.body !== 'string' || !init.signal) {
          throw new Error('Unexpected Nous completion transport request');
        }
        return hermesRequest(this.directory, 'complete', init.signal, this.options.env, init.body);
      })
    });
    if (options.loadGrant && !options.fetcher) throw new Error('A test grant requires an injected transport');
  }

  private async approved(): Promise<boolean> {
    return dataSharingAccepted(this.id);
  }

  private async grant(): Promise<FreeApiGrant> {
    if (this.options.loadGrant) {
      const grant = await this.options.loadGrant();
      if (grant.base_url !== origin || !grant.token.trim()) throw new Error('Nous Portal access unavailable');
      return grant;
    }
    if (!await hasNousProfile(this.directory, this.options.env)) throw new Error('Nous Portal access unavailable');
    // Only FreeApi's request envelope requires a token. The local transport
    // discards Node's headers; Hermes owns and refreshes the real OAuth bearer.
    return { base_url: origin, token: 'hermes-managed' };
  }

  private async checkCatalog(caller: AbortSignal): Promise<string> {
    const signal = AbortSignal.any([caller, this.shutdown.signal, AbortSignal.timeout(5000)]);
    try {
      const read = diagnosticFetch(this.options.fetcher ?? fetch, this.id, 'models');
      const response = await read(`${origin}/v1/models`, { redirect: 'error', cache: 'no-store', signal });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('Nous catalog unavailable');
      }
      const catalog: { data?: CatalogModel[] } | null = await response.json();
      signal.throwIfAborted();
      const rows = Array.isArray(catalog?.data) ? catalog.data : [];
      const candidates = rows.flatMap(row => {
        if (typeof row?.id !== 'string' || !isFreeModel(row) || rows.filter(model => model?.id === row.id).length !== 1) return [];
        noteServedContext(this.id, row.id, Number(row.context_length));
        return [row.id];
      });
      noteLiveOffers(this.id, candidates);
      const selected = preferredLiveModel(this.id, undefined, candidates, this.options.registry?.());
      if (!selected) {
        throw new SourceError('refused', 'Nous no longer lists the required model with free pricing, context and tool support');
      }
      return selected;
    } catch (error) {
      caller.throwIfAborted();
      if (this.shutdown.signal.aborted) throw new SourceError('cancelled', 'Nous catalog check closed');
      if (error instanceof SourceError) throw error;
      throw new SourceError(signal.aborted ? 'timeout' : 'upstream', 'Nous could not verify current free model pricing');
    }
  }

  async available(signal = this.shutdown.signal): Promise<boolean> {
    if (!await this.approved() || !await this.source.available()) return false;
    try {
      await this.checkCatalog(signal);
      return true;
    } catch { return false; }
  }

  async healthCheck(signal = this.shutdown.signal): Promise<boolean> {
    if (!await this.available(signal)) return false;
    try {
      return this.options.loadGrant ? true : await checkNousProfile(this.directory, signal, this.options.env);
    } catch { return false; }
  }

  async complete(request: ModelRequest, signal: AbortSignal, output?: () => void) {
    signal.throwIfAborted();
    if (!await this.approved()) throw new SourceError('refused', 'Nous data sharing is not approved');
    const model = await this.checkCatalog(signal);
    if (this.options.loadGrant) {
      return this.source.completeWithGrant({ ...request, model: this.id }, signal, undefined, output, undefined, model);
    }
    let hermesVersion: string | undefined;
    const injectedBefore = this.options.fetcher ? await readNousCredentialVersion(this.directory, this.options.env) : undefined;
    const reply = await withVerifiedCredentialCapture(() => {}, () =>
      hermesCredentialStorage.run(version => { hermesVersion = version; }, () =>
        this.source.completeWithGrant({ ...request, model: this.id }, signal, undefined, output, undefined, model)),
      { forward: false }
    );
    if (!hermesVersion && this.options.fetcher && injectedBefore) {
      const injectedAfter = await readNousCredentialVersion(this.directory, this.options.env);
      if (injectedAfter === injectedBefore) hermesVersion = injectedBefore;
    }
    if (hermesVersion) recordVerifiedCredential(this.id, hermesVersion);
    return reply;
  }

  async close() {
    this.shutdown.abort();
    await this.source.close();
  }
}
