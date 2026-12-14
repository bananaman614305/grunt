#!/usr/bin/env node
import { FleetSignals, SIGNAL_INTERVAL } from './signals.js';
import { configRoot as configDir, gruntEnv } from '../brand.js';
import { isDeclarativeAdapter, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { Adapter } from '../registry.js';
import { isEligibleRegistryProvider } from './provider-selection.js';
import { recommendedAdapters } from './routing.js';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename } from 'node:path';
import { serve } from '@hono/node-server';
import { createLocalApp } from './api.js';
import { OBSERVATION_PATH } from './daemon-client.js';
import type { ObservationRuntime } from './observe.js';
import { SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { isDeclarativeAppBackedOff } from './declarative-app.js';
import { accountParkedLocally } from './provider-refusal.js';
import { readEffectiveRegistry, RegistrySync } from './registry.js';
import { PostHogTelemetry, anonymousId, postHogKey } from './telemetry.js';
import { isDeepStrictEqual } from 'node:util';
import { createSourceMaintenance } from './runtime-maintenance.js';
import { RESERVE_CODING_ROUTES, SourceRecovery, countsTowardRecovery, isCodingRoute, isQuotaLow } from './recovery.js';
import { BROWSER_CONCURRENCY, SETUP_CONCURRENCY } from './parallel.js';
import { readKiloRoute, readSetupSession } from './setup-session.js';
import { setupFailureReason } from './setup-failure.js';
import { withVerifiedCredentialCapture } from './attempt-context.js';
import { activeProviderCredential } from './provider-grant.js';
import { isDeadGrant } from './dead-key.js';
import { DiagnosticsStore } from './diagnostics.js';
import { installedRuntimeVersion } from './runtime-version.js';
import { createRuntimeRoutingHistory } from './runtime-routing.js';
import { configure } from './source-factory.js';

export { configure } from './source-factory.js';
export const HOST = '127.0.0.1';

/**
 * Wraps a local API fetch handler so verifying `/v1/chat/completions` probes
 * attach the exact dispatch-derived credential version in
 * `X-Grunt-Verified-Credential-Version` without modifying `src/local/api.ts`.
 */
export function wrapVerifiedCompletionFetch(
  fetchHandler: (request: Request) => Response | Promise<Response>,
  getVerifying: () => ReadonlySet<string>
): (request: Request) => Promise<Response> {
  return async request => {
    const path = new URL(request.url).pathname;
    const verifyingAtStart = new Set(getVerifying());
    const requested = request.headers.get('x-grunt-verify-credential') === '1';
    if (request.method !== 'POST' || path !== '/v1/chat/completions' || (!requested && verifyingAtStart.size === 0)) {
      return await fetchHandler(request);
    }
    const captured = new Map<string, string>();
    const response = await withVerifiedCredentialCapture((sourceId, version) => {
      captured.set(sourceId, version);
    }, () => fetchHandler(request));
    const answered = response.headers.get('x-grunt-source');
    if (response.ok && answered && (requested || verifyingAtStart.has(answered) || getVerifying().has(answered))) {
      const version = captured.get(answered);
      if (version) {
        const headers = new Headers(response.headers);
        headers.set('x-grunt-verified-credential-version', version);
        return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
      }
    }
    return response;
  };
}
function positive(value: string | undefined, fallback: number): number {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Pool size and timeout must be positive integers. Check GRUNT_PORT / GRUNT_MAX_OPEN_ROUTES or run: usegrunt --help');
  return number;
}
export function start(env = process.env) {
  const startedAt = Date.now();
  const directory = configDir(env);
  let registry = structuredClone(readEffectiveRegistry(directory));
  let anonymousKilo = false;
  const signals = new FleetSignals(env.GRUNT_SIGNALS_URL, fetch, Date.now,
    postHogKey(env) && !env.GRUNT_REGISTRY_URL ? () => anonymousId(directory) : undefined);
  // A custom registry can define its own route IDs and fleet overlay.
  const refreshSignals = () => env.GRUNT_REGISTRY_URL && !env.GRUNT_SIGNALS_URL ? Promise.resolve() : signals.refresh();
  const sources = configure(env, () => registry, () => anonymousKilo, id => signals.prior(id));
  let diagnostics: DiagnosticsStore | undefined;
  const runtimeVersion = installedRuntimeVersion();
  const diagnosticReady = DiagnosticsStore.open({ directory, ...(runtimeVersion ? { runtimeVersion } : {}) }).then(store => { diagnostics = store; sources.setDiagnostics(store); });
  const routingHistory = createRuntimeRoutingHistory(sources, { directory, notify: console.error });
  // Upload only aggregate observations for listed routes.
  const telemetry = new PostHogTelemetry({ directory, env,
    listed: () => registry.adapters.map(adapter => adapter.id), retired: id => sources.retired(id),
    stats: () => ({ openRoutes: sources.sources.filter(source => routable(source.id) && sources.openRoute(source.id)).length, enabledSources: sources.sources.length }),
    ...(runtimeVersion ? { version: runtimeVersion } : {}) });
  sources.setFeedback((id, outcome, elapsed, tool, ttft, tps, toolWorkload, anomaly) => {
    if (accountParkedLocally(directory, id)) return;
    telemetry.record(id, outcome, elapsed, tool, ttft);
    if (registry.adapters.some(route => route.id === id)) signals.enqueue(id, outcome, !!toolWorkload, ttft, tps, anomaly);
  });

  // Routes the background pass is signing up show as connecting in status.
  let opening = new Set<string>();
  const reconcile = () => {
    sources.preparing.clear();
    for (const id of sources.pending) sources.preparing.add(id);
    for (const id of opening) {
      if (sources.sources.some(source => source.id === id)) sources.preparing.add(id);
    }
  };
  // Foreground setup ends at its first working route and leaves the remaining
  // signups to the route pass, which cannot start while setup holds its session.
  let foreground = false;
  let setupReleased = false;
  // Serialize snapshots so an older filesystem read cannot overwrite a newer
  // provider release while requests and registry checks run concurrently.
  let sessionRead: Promise<unknown> = Promise.resolve();
  const refreshSession = (passive = false) => {
    const result = sessionRead.then(async () => {
      sources.refreshPool();
      const session = await readSetupSession(directory);
      const foregroundSession = Boolean(session && !session.background && session.owned.size);
      setupReleased ||= foreground && !foregroundSession;
      foreground = foregroundSession;
      // Setup owns the Kilo route while it runs; afterwards keep the verified one.
      anonymousKilo = session?.owned.has('kilo')
        ? (session.background
          ? (session.kiloAccount ? false : await readKiloRoute(directory) === 'anonymous')
          : session.anonymousKilo === true)
        : await readKiloRoute(directory) === 'anonymous';
      sources.pending.clear();
      for (const id of session?.pending ?? []) if (sources.sources.some(source => source.id === id)) sources.pending.add(id);
      sources.verifying.clear();
      for (const id of session?.verifying ?? []) if (sources.pending.has(id)) sources.verifying.add(id);
      if (foregroundSession) {
        for (const id of session!.owned) {
          if (!session!.pending.has(id) && !(id === 'kilo' && session!.anonymousKilo === true)) {
            recovery.clearOwnerAction(id);
          }
        }
      }
      reconcile();
      // Setup just finished: resume eligible background recovery and send queued setup_completed now.
      if (setupReleased && !foreground && !passive) {
        setupReleased = false;
        triggerRecovery();
        void telemetry.exchange();
      }
      return session;
    });
    sessionRead = result.catch(() => {});
    return result;
  };
  const port = positive(gruntEnv('PORT', env), 8788);
  if (port > 65535) throw new Error('GRUNT_PORT must be at most 65535. Set GRUNT_PORT to 1-65535 (or unset it), then run: usegrunt setup');
  // Open routes (docs/router.md): listed, not scout-retired or router-retired, and configured.
  const listedAndSupported = (id: string) => isEligibleRegistryProvider(registry, id) && !sources.retired(id);
  const routable = (id: string) => listedAndSupported(id) && !accountParkedLocally(directory, id) && !sources.pending.has(id);
  const configuredAccess = async (source: Source) => {
    if (!routable(source.id)) return false;
    try { return await sources.available(source); }
    catch (error) { return error instanceof SourceError && error.code === 'timeout' ? undefined : false; }
  };
  const live = async (source: Source) => await configuredAccess(source) === true && sources.openRoute(source.id);
  const maxOpenRoutes = positive(gruntEnv('MAX_OPEN_ROUTES', env), RESERVE_CODING_ROUTES);
  const rawBackgroundConcurrency = gruntEnv('BACKGROUND_SIGNUP_CONCURRENCY', env);
  const backgroundSignupConcurrency = rawBackgroundConcurrency === undefined
    ? undefined
    : Math.min(positive(rawBackgroundConcurrency, BROWSER_CONCURRENCY), SETUP_CONCURRENCY);
  const adapterFor = (id: string) => registry.adapters.find(adapter => adapter.id === id);
  const firstSignals = refreshSignals();
  const recovery = new SourceRecovery({ directory, signupWeight: id => signals.signup(id), registry: () => registry, maxOpenRoutes,
    ...(backgroundSignupConcurrency !== undefined ? { concurrency: backgroundSignupConcurrency } : {}),
    eligible: id => routable(id),
    resignupEligible: id => listedAndSupported(id) && sources.sources.some(source => source.id === id && !source.refusalRecorded?.()),
    candidates: async () => {
      await firstSignals;
      const ids: string[] = [];
      for (const adapter of recommendedAdapters(registry, Date.now(), id => signals.prior(id))) {
        const source = sources.sources.find(source => source.id === adapter.id);
        if (!source || !routable(source.id)) continue;
        if (isDeclarativeAppAdapter(adapter) && await isDeclarativeAppBackedOff(adapter.id, directory)) continue;
        if (await sources.signupCandidate(source)) ids.push(source.id);
      }
      return ids;
    },
    open: async () => {
      const countable = sources.sources.filter(source => countsTowardRecovery(source, directory, adapterFor(source.id), {
        failureCause: sources.failureCause(source.id),
        errorCode: sources.errorCode(source.id)
      }));
      return (await Promise.all(countable.map(async source => await live(source) && !isQuotaLow(source.quotaObserved?.())))).filter(Boolean).length;
    },
    openingChange: active => { opening = new Set(active); reconcile(); },
    verifyAttempt: async ({ id, signal }) => {
      const state = await refreshSession(true);
      if (!sources.sources.some(source => source.id === id)) return { ok: true };
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      let capturedVersion: string | undefined;
      try {
        await withVerifiedCredentialCapture((sourceId, version) => {
          if (sourceId === id) capturedVersion = version;
        }, () => sources.complete({
          model: id,
          cwd: directory,
          messages: [{ role: 'user', content: 'Reply with one word: ready' }],
          tools: [],
          stream: false,
          maxTokens: 16,
          ...(id === 'freepi' ? { publicContext: true } : {})
        }, probeSignal));
        if (id === 'kilo' && state?.kiloAccount) {
          const installed = await activeProviderCredential('kilo', directory).catch(() => undefined);
          if (!installed || await isDeadGrant(directory, 'kilo', installed.grant)) {
            return { ok: false, reason: 'key test failed' };
          }
        }
        return { ok: true, ...(capturedVersion ? { credentialVersion: capturedVersion } : {}) };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof SourceError && error.code === 'quota') {
          return { ok: false, reason: 'quota exhausted', preserveCredential: true };
        }
        return { ok: false, reason: setupFailureReason(error) };
      }
    },
    signedUp: (id, ok) => { if (!accountParkedLocally(directory, id)) telemetry.signup(id, ok); },
    settled: (id, reason) => { sources.setSetupFailure(id, reason); void refreshSession(true); },
    notify: console.error });
  // Account acquisition is distinct from registry refresh, dispatch and daily
  // access maintenance. Read the explicit operator policy once at startup.
  const acquireAccounts = gruntEnv('BACKGROUND_ACCOUNT_ACQUISITION', env) !== '0';
  const triggerRecovery = () => { if (acquireAccounts) recovery.trigger(); };
  sources.setRecovery(options => {
    if (!acquireAccounts) return;
    if (options?.exhausted) recovery.exhausted();
    else recovery.trigger();
  });
  sources.setRouteDropped(id => {
    if (!acquireAccounts) return;
    if (sources.needsKeyReplacement(id)) recovery.queueResignup(id);
    void recovery.lowRoutes();
  });
  sources.setDemandPressure(({ reason, source, activeRequests }) => {
    if (!acquireAccounts) return;
    if (reason === 'low_quota') {
      if (isCodingRoute(source, directory, adapterFor(source.id)) && isQuotaLow(source.quotaObserved?.())) {
        void recovery.demandCheck();
      }
      return;
    }
    const readyGreat = sources.sources.filter(candidate =>
      routable(candidate.id)
      && sources.readyRoute(candidate.id)
      && countsTowardRecovery(candidate, directory, adapterFor(candidate.id), {
        failureCause: sources.failureCause(candidate.id),
        errorCode: sources.errorCode(candidate.id)
      })
    ).length;
    if (activeRequests >= readyGreat && readyGreat < maxOpenRoutes) {
      void recovery.demandCheck();
    }
  });
  let published: string | undefined;
  const sync = new RegistrySync({ directory, ...(env.GRUNT_REGISTRY_URL ? { url: env.GRUNT_REGISTRY_URL } : {}),
    changed: current => {
      // A newer publication that changes a retired route's entry gives it a fresh try.
      const previousAdapters = resolveRegistryMigrations(registry).adapters;
      const same = (adapter: Adapter) => {
        const previous = previousAdapters.find(item => item.id === adapter.id);
        return !!previous && isDeepStrictEqual(previous, adapter);
      };
      if (published !== undefined && Date.parse(current.published) > Date.parse(published)) sources.unretire(resolveRegistryMigrations(current).adapters.filter(adapter => !same(adapter)).map(adapter => adapter.id));
      published = current.published;
      registry = current;
      sources.adopt(current);
    },
    exchange: () => telemetry.exchange(),
    synced: () => { if (acquireAccounts) recovery.synced(); }, notify: console.error
  });
  const pingTimer = setInterval(() => { void signals.flush(); }, 15_000);
  pingTimer.unref();
  const telemetryTimer = setInterval(() => { void telemetry.exchange(false); }, 15 * 60_000);
  telemetryTimer.unref();
  const fleetTimer = setInterval(() => { void refreshSignals(); }, SIGNAL_INTERVAL);
  fleetTimer.unref();
  const maintenance = createSourceMaintenance(sources, {
    directory, registry: () => registry, refreshSession: () => refreshSession(true), notify: console.error
  });
  // Registry downloads and access maintenance are independent. Only the route
  // pass above provisions accounts, in the background, after each registry sync
  // and when no source can answer. It never hands a browser to a person.
  // Routes decide data sharing from the current policy, so serving never waits on the wizard's receipt.
  const loaded = sync.load().catch(() => console.error('Saved registry could not be loaded; using the bundled list'));
  const ready = Promise.all([diagnosticReady, routingHistory.ready, loaded]).then(() => refreshSession());
  let readiness: NonNullable<ObservationRuntime['readiness']> = 'starting';
  void ready.then(() => { readiness = 'ready'; }, () => { readiness = 'failed'; });
  void ready.then(() => sync.start()).catch(() => console.error('Registry sync could not start; using the bundled list'));
  void ready.then(() => {
    for (const source of sources.sources) {
      const adapter = registry.adapters.find(entry => entry.id === source.id);
      const catalog = (adapter && !adapter.model && !adapter.models) || ['opencode', 'freepi', 'kilo', 'numes', 'beatapi', 'nvidia', 'ifm', 'antseed-vikey'].includes(source.id)
        || isDeclarativeAdapter(adapter) && (adapter.declarative.modelsEndpoint || adapter.declarative.compatibleApi?.catalogAvailabilityPath);
      if (catalog && routable(source.id)) void sources.available(source).catch(() => {});
    }
  }).catch(() => {});
  void ready.then(() => maintenance.start()).catch(() => console.error('Daily maintenance could not start; run usegrunt setup to repair local configuration'));
  const redactedSettings = ['OPENCODE_URL', 'CONFIG_DIR']
    .filter(name => gruntEnv(name, env) !== undefined);
  if (env.GRUNT_REGISTRY_URL) redactedSettings.push('REGISTRY_URL');
  const app = createLocalApp(sources, { port, log: cwd => console.error(`grunt working directory: ${cwd}`),
    observation: () => ({ version: runtimeVersion, startedAt, port, readiness, config: {
      telemetry: telemetry.enabled, backgroundAccountAcquisition: acquireAccounts,
      registry: env.GRUNT_REGISTRY_URL ? 'custom' : 'bundled_and_public', redactedSettings
    } }) });
  const verifiedFetch = wrapVerifiedCompletionFetch(app.fetch, () => sources.verifying);
  const server = serve({ fetch: async request => {
    const path = new URL(request.url).pathname;
    // Observation stays available during startup and stalled session refreshes.
    if (request.method !== 'GET' || path !== OBSERVATION_PATH) {
      await ready;
      // Status still shows setup progress without starting the next acquisition pass.
      if (request.method !== 'GET' || path !== '/v1/diagnostics/metrics') {
        const statusRequest = request.method === 'GET' && path === '/v1/status';
        const setupComplete = statusRequest && request.headers.get('X-Grunt-Setup-Complete') === '1';
        if (setupComplete) await sync.load();
        await refreshSession(statusRequest && !setupComplete);
      }
    }
    return verifiedFetch(request);
  }, hostname: HOST, port }, () => console.error(`grunt model API: http://${HOST}:${port}/v1`));
  let closing = false;
  const close = async () => { if (closing) return; closing = true; clearInterval(fleetTimer); clearInterval(pingTimer); clearInterval(telemetryTimer); await Promise.all([maintenance.close(), sync.close(), recovery.close()]); await sources.close(); await routingHistory.close(); await diagnosticReady; await diagnostics?.close(); server.close(); };
  process.once('SIGINT', close); process.once('SIGTERM', close);
  return { server, close };
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  if (typeof GRUNT_DAEMON_BUNDLE !== 'undefined') start();
  else if (process.argv[2] === 'codex') {
    try {
      const { launchCodex } = await import('./harnesses.js');
      process.exitCode = await launchCodex(process.argv.slice(3));
    } catch (error) { console.error(error instanceof Error ? error.message : 'Could not launch Codex'); process.exitCode = 1; }
  } else if (process.argv[2] === 'update') {
    try {
      if (process.argv.length > 3) throw new Error('Usage: usegrunt update');
      const { updateRuntime } = await import('./update.js');
      const result = await updateRuntime({ notify: line => console.log(line) });
      console.log(`${result.backup ? 'grunt updated to' : 'grunt already running'} ${result.version}; ${result.active ? `daemon ready on port ${result.port}` : 'service remains stopped'}`);
    } catch (error) { console.error(error instanceof Error ? error.message : 'Could not update grunt. Run: usegrunt update'); process.exitCode = 1; }
  } else if (process.argv[2] === 'status') {
    const { statusCommand } = await import('./dashboard.js');
    const { HARNESSES } = await import('./harnesses.js');
    try { await statusCommand(process.argv.slice(3), { harnesses: HARNESSES }); }
    catch (error) { console.error(error instanceof Error ? error.message : 'Could not read grunt status. Run: usegrunt status'); process.exitCode = 1; }
  } else if (process.argv[2] === 'ui' || process.argv[2] === 'dashboard') {
    try { const { uiCommand } = await import('./ui-server.js'); await uiCommand(process.argv.slice(3)); }
    catch (error) { console.error(error instanceof Error ? error.message : 'Could not start the local Grunt UI. Run: usegrunt ui --help'); process.exitCode = 1; }
  } else if (process.argv[2] === 'observe') {
    try { const { observeCommand } = await import('./observe-cli.js'); await observeCommand(process.argv.slice(3)); }
    catch (error) { console.error(error instanceof Error ? error.message : 'Could not observe the local Grunt daemon. Run: usegrunt observe --help'); process.exitCode = 1; }
  } else if (process.argv[2] === 'efficiency') {
    try { const { efficiencyCommand } = await import('./efficiency-cli.js'); await efficiencyCommand(process.argv.slice(3)); }
    catch { console.error('Grunt efficiency command failed; check arguments and local measurement availability. Run: usegrunt efficiency --help'); process.exitCode = 1; }
  } else if (process.argv[2] === 'execution-host') {
    try {
      const { executionHostCommand } = await import('./efficiency-host.js');
      await executionHostCommand(process.argv.slice(3));
    } catch (error) { console.error(error instanceof Error ? error.message : 'Grunt execution host failed. Run: usegrunt --help'); process.exitCode = 1; }
  } else if (process.argv[2] === 'jobs') {
    console.error('Grunt background jobs were removed. Use your coding harness\'s own background tasks and subagents (Claude Code, Codex and OpenCode have them built in).');
    process.exitCode = 1;
  } else if (process.argv[2] === 'workers') {
    console.error('Grunt subworkers were removed. Use your coding harness\'s own subagents (Claude Code, Codex and OpenCode have them built in). Retained worker artifacts, if any, are no longer managed by Grunt.');
    process.exitCode = 1;
  } else if (process.argv[2] === 'vault') {
    try {
      const { vaultCommand } = await import('./vault-cli.js');
      await vaultCommand(process.argv.slice(3));
    } catch (error) { console.error(error instanceof Error ? error.message : 'Grunt vault command failed. Run: usegrunt vault --help'); process.exitCode = 1; }
  } else if (process.argv[2] === 'apps') {
    try {
      const { appsCommand } = await import('./app-sandbox.js');
      await appsCommand(process.argv.slice(3));
    } catch (error) { console.error(error instanceof Error ? error.message : 'Grunt apps command failed. Run: usegrunt apps list'); process.exitCode = 1; }
  } else if (['--help', '-h'].includes(process.argv[2] ?? '')) {
    console.log('Usage: usegrunt [setup | update | codex [--cd <directory>] [args...] | add <provider> [--force] | apps <list|clean [<id>|--all]> | vault <list|set|export|remove> | status [--watch] [--json] [--port <port>] | ui [--port <port>] [--ui-port <port>] [--no-open] [--bind <ip> | --tailscale] [--snapshot <file.html>] | observe [--limit <N>] [--json] [--port <port>] | efficiency metrics [--port <port>] [--since <epoch-ms>] [--until <epoch-ms>] | execution-host <serve|tick|status> --config <private-policy.json>]\n\nRun setup to connect free sources, apps to inspect or clean sandboxed CLI apps, vault to manage direct local API keys, update to refresh the installed daemon, status --watch for the terminal view, or ui (alias dashboard) for the local web console.\nRun observe --help for request, attempt, and daemon diagnostics.');
  } else if (['setup', 'add'].includes(process.argv[2] ?? '') || (!process.argv[2] && basename(process.argv[1]) === 'usegrunt' && process.env.GRUNT_DAEMON !== '1')) {
    const { wizard } = await import('./wizard.js');
    try {
      await wizard(process.argv[2] === 'add' ? process.argv[3] ?? '' : undefined, undefined, { force: process.argv[2] === 'add' && process.argv.slice(4).includes('--force') });
    }
    catch (error) { console.error(error instanceof Error ? error.message : 'grunt setup failed. Run: npx usegrunt setup'); process.exitCode = 1; }
  } else if (!process.argv[2] || process.argv[2] === 'serve') start();
  else { console.error('Unknown grunt command. Run usegrunt --help.'); process.exitCode = 1; }
}
