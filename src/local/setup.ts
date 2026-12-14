import { POLLINATIONS_STORE } from './pollinations-setup.js';
import { BEATAPI_STORE } from './beatapi-setup.js';
import { IFM_STORE } from './ifm-setup.js';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bundledRegistry, resolveRegistryMigrations, disabledAdapters, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired, isSupportedRuntimeAdapter } from '../registry.js';
import type { DeclarativeAdapter, Registry } from '../registry.js';
import { BROWSER_CONCURRENCY } from './parallel.js';
import { Nvidia, writeNvidiaGrant } from './nvidia.js';
import { GrantVerificationError, checkGrantProof, newGrantProof, verifyBillingGrant } from './grant-verification.js';
import type { GrantContext } from './grant-verification.js';
import { setupMistralVibe } from './mistral-vibe-setup.js';
import { setupLiveKit } from './livekit-setup.js';
import { setupPollinations } from './pollinations-setup.js';
import { setupBeatAPI } from './beatapi-setup.js';
import { setupPerch } from './perch-setup.js';
import { setupNous } from './nous-setup.js';
import { bundledDeclarativeEntry, DeclarativeApi, declarativeSquireStore, setupAccountPath, setupDeclarativeApi } from './declarative-api.js';
import { setupDeclarativeApp } from './declarative-app.js';
import { openCodeApp, verifyOpenCode } from './opencode-app.js';
import { setupCrowLLM } from './crowllm-setup.js';
import { setupAntseedVikey } from './antseed-vikey-setup.js';
import { setupIfm } from './ifm-setup.js';
import { setupFreePi } from './freepi-setup.js';
import { setupNumes } from './numes-setup.js';
import { configRoot, gruntEnv } from '../brand.js';
import { verifyKiloAccess, verifyKiloGrant } from './kilo.js';
import { clearDeadKeys, hasDeadKey, isDeadGrant, isDeadReference, isKeyAuthRejection, recordDeadKey } from './dead-key.js';
import { dataSharingAccepted, dataSharingPolicies, registryDataSharingPolicies } from './data-sharing.js';
import { isLocalVaultReference, localVaultReference, parseLocalVaultReference, resolveSquireGrant, readGrantReceipt, standingSquireGrant, validateProviderGrant, writeDeclarativeProviderGrant, writeGrantReceipt, writePrivateProviderGrant } from './provider-grant.js';
import type { FreeApiGrant } from './free-api.js';
import { assertProviderNotRefused, clearProviderRefusal, isAccountRefusal, readProviderRefusal, recordProviderRefusal } from './provider-refusal.js';
import {
  credentialFingerprint,
  defaultProviderOrigin,
  deleteVaultEntry,
  extractCredentialSecret,
  isApiKeyFieldName,
  isVaultProvider,
  listVaultEntries,
  providerAllowedRequestOrigins,
  readVaultGrant,
  redactVaultSecrets,
  validateDirectOrigin,
  withNamedLock,
  writeVaultEntry
} from './vault.js';
import type { VaultProvider } from './vault.js';
import { persistCapturedCredential, SIGNUP_CONSENTS, vaultProviderForService } from './signup-mcp.js';
import type { InMemoryCapturedGrant } from './signup-mcp.js';
import { driveSignupBrowser, readSignupEmail, signupEmailAddress } from './signup-browser.js';
import type { OpenSignupBrowser } from './signup-browser.js';
import { SignupModels } from './signup-models.js';
import { buildGruntSquireEnv, connectSignupBrowser, isSquireUpgradeOrProfileError } from './squire-connect.js';
import type { SignupRuntime, SignupCeremonyOpenInfo } from './squire-connect.js';
import type { SquireResolutionOptions } from './squire-client-path.js';
import { SquireNativeCrashError } from './squire-client-path.js';
import { SIGNUP_CAPTCHA_REQUIRED, SetupOwnerAction, SetupRefusal, SignupCaptchaRequired, classifyOwnerActionStop, isOwnerActionError, setupFailureReason } from './setup-failure.js';
import { removePrivateFile } from './private-file.js';
import { currentAttemptTracker } from './signup-attempt.js';
import type { SignupAttemptRollbackTracker } from './signup-attempt.js';
import { SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { GEMINI_STORE, setupGemini } from './gemini.js';
import { SQUIRE_CONNECT_COMMAND } from './dependency-hints.js';

import type { ProvisionInput, SetupSquire, SquireCredential as Credential, SquireCredentialExportResult, SquireDiagnostic, SquireRun as Run } from './setup-squire.js';
export type { ProvisionInput, SetupSquire, SquireCredentialExportResult } from './setup-squire.js';
export const PROVIDERS: Record<string, string> = { cloudflare: 'https://dash.cloudflare.com/profile/api-tokens', groq: 'https://console.groq.com/keys', gemini: 'https://aistudio.google.com/apikey', cerebras: 'https://cloud.cerebras.ai/platform/api-keys', kilo: 'https://app.kilo.ai/profile', nvidia: 'https://build.nvidia.com/settings/api-keys', zro: 'https://zro.moonmath.ai/overview', tokenharbor: 'https://tokenharbor.ai/dashboard', runcrate: 'https://www.runcrate.ai/auth/signup', 'mistral-vibe': 'https://console.mistral.ai', livekit: 'https://cloud.livekit.io', pollinations: 'https://enter.pollinations.ai', beatapi: 'https://beatapi.io', perch: 'https://www.perchai.app', nous: 'https://portal.nousresearch.com/login', kenari: 'https://kenari.id/login', numes: 'https://numes.ai/dashboard', goedel: 'https://inference.goedelmachines.com/keys', crowllm: 'https://crowllm.com/keys', fikra: 'https://fikraapi.co.ke/account/signup', openference: 'https://openference.com/register', darus: 'https://gtw.ai.id/masuk', 'aperture-ai': 'https://www.aperture-ai.run/login.html', 'reflection-beam': 'https://kilo.ai/docs/getting-started/using-kilo-for-free', 'antseed-vikey': 'https://antseed.com/docs/', millionseek: 'https://100milionseek.top/signup', freepi: 'https://freepi.ai', ifm: 'https://platform.ifm.ai/api-keys' };
export type Provider = keyof typeof PROVIDERS;
const sameService = (credential: Credential, service: string) => credential.service?.trim().toLowerCase() === service.trim().toLowerCase();
function apiKeyField(credential: Credential, provider: Provider): string | undefined {
  return credential.field_names.find(field => isApiKeyFieldName(field, provider));
}
// Select only diagnostic text, never serialize the browser result or vault data.
function setupReason(...values: unknown[]): string {
  return [...new Set(values.filter((value): value is string => typeof value === 'string')
    .map(redactedText).filter(Boolean))].join(' ');
}
function redactedText(value: string) {
  return value.normalize('NFKC')
    .replace(/\p{Cc}|\p{Cf}/gu, ' ')
    .replace(/https?:\/\/\S+/gi, '[link omitted]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[redacted]')
    .replace(/\b(?:gsk_|nvapi-|sk-|sk_|ghp_|eyJ)[A-Za-z0-9_+/.=-]+/g, '[redacted]')
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, '[redacted]')
    .split(/(?<=[.!?;])\s+/)
    .filter(sentence => !/\b(?:passwords?|passcodes?|passphrases?|secrets?|credentials?|authorization|cookies?|session[ _-]+tokens?)\b/i.test(sentence))
    .map(sentence => sentence.trim() === 'Choose one current target key, or DONE, BLOCKED, NONE_OF_THESE, or WAIT.' ? sentence
      // Alphabetic words can also be credentials. Preserve field descriptions,
      // but discard the entire value prose rather than guessing safe words.
      : sentence.replace(/(\b(?:api[ _-]?)?(?:key|token)s?\b["']?\s*[:=]?\s*)(.*)/i, (_match, label: string, words: string) => label
        + (!/["':=]/.test(label) && /^(?:name|alias|label)\s+field(?:[.!?;]|\s|\[redacted\]|\[link omitted\])*$/i.test(words)
          ? words : '[redacted]')))
    .join(' ')
    .replace(/\s+/g, ' ').trim();
}
function squireWords(result: ObjectValue) {
  const question = typeof result.question === 'string' ? redactedText(result.question) : '';
  const confidence = typeof result.confidence === 'number' && Number.isFinite(result.confidence) ? result.confidence.toFixed(2) : '';
  const reason = setupReason(result.reason);
  return [question && `Squire asked: ${question}`, confidence && `confidence ${confidence}`, reason && `Squire's reason: ${reason}`].filter(Boolean).join('; ');
}
// A stopped page with no controls shows only the provider's own message, such
// as a network block. Its words, redacted like other reasons, explain the stop.
function connectionReason(value: string): string {
  return redactVaultSecrets(value)
    .replace(/[A-Za-z0-9_+/-]{32,}={0,2}/g, '[redacted]')
    .replace(/\p{Cc}|\p{Cf}/gu, ' ').replace(/\s+/g, ' ').trim();
}
function setupStopped(message: string, ...values: unknown[]): Error {
  const reason = setupReason(...values);
  return new Error(reason ? `${message}: ${reason}` : message);
}
export class SetupFailure extends SetupRefusal {
  constructor(reason: string) { super(reason, reason); }
}

function trackVault<T>(
  provider: VaultProvider,
  directory: string,
  work: () => Promise<T>,
  tracker?: SignupAttemptRollbackTracker
): Promise<T> {
  const active = tracker ?? currentAttemptTracker();
  return active ? active.trackVault(provider, directory, work) : work();
}

function trackFile<T>(
  filePath: string,
  work: () => Promise<T>,
  tracker?: SignupAttemptRollbackTracker
): Promise<T> {
  const active = tracker ?? currentAttemptTracker();
  return active ? active.trackFile(filePath, work) : work();
}

// The provider's own HTTP 401 or 403 to a request with the saved key.
const rejectedStatus = (error: unknown) => error instanceof SourceError && [401, 403].includes(error.diagnostics?.httpStatus ?? 0) ? error.diagnostics!.httpStatus : undefined;
// A provider fault (HTTP 5xx, network error or timeout) says nothing about the key.
const transientFailure = (error: unknown) => error instanceof Error && error.name === 'TimeoutError' || error instanceof SourceError && (error.code === 'timeout'
  || error.code === 'upstream' && (error.diagnostics?.httpStatus === undefined || error.diagnostics.httpStatus >= 500));

export async function setupProviders(squire: SetupSquire, router: { addGrant(platform: string, grant: { base_url: string; token: string }, context?: { exported?: boolean; staged?: boolean }): Promise<void>; addVerifiedGrant?(platform: string, grant: { base_url: string; token: string }, context?: GrantContext): Promise<void>; hasKey?(platform: string): Promise<boolean> }, options: { providers: Provider[]; notify: (line: string) => void; signal?: AbortSignal | undefined; directory?: string; background?: boolean; exportToVault?: boolean; stageExport?: boolean; onAccessReused?: (id: string) => void; tracker?: SignupAttemptRollbackTracker; skipPreflight?: boolean } ) {
  const pending: string[] = [];
  const dropped: string[] = [];
  const reused: string[] = [];
  const ownerActions = new Map<string, string>();
  const dropReasons = new Map<string, string>();
  const tracker = options.tracker ?? currentAttemptTracker();
  const markReused = (provider: string) => {
    if (!reused.includes(provider)) reused.push(provider);
    options.onAccessReused?.(provider);
  };
  const drop = (provider: string, reason?: string, diagnostic?: SquireDiagnostic) => {
    const safe = [setupReason(reason), diagnostic && squireWords(diagnostic)].filter(Boolean).join('; ');
    options.notify(`${provider}: dropped; Squire cannot complete signup automatically${safe ? `: ${safe}` : ''}`);
    dropped.push(provider);
    if (safe) dropReasons.set(provider, safe);
  };
  for (const provider of options.providers) {
    options.signal?.throwIfAborted();
    let inconclusive: { error: unknown } | undefined;
    const rememberFailure = (error: unknown) => {
      options.signal?.throwIfAborted();
      if (error instanceof SourceError && error.code === 'cancelled' || error instanceof Error && error.name === 'AbortError') throw error;
      inconclusive ??= { error };
    };
    // HTTP 403 or a banned account: record it and stop. Signing up again would
    // only create more accounts for a provider that refuses this one.
    const stopIfRefused = async (error: unknown) => {
      options.signal?.throwIfAborted();
      if (isAccountRefusal(error)) throw await recordProviderRefusal(options.directory ?? configRoot(), provider, error);
    };
    if (!options.skipPreflight) await assertProviderNotRefused(options.directory ?? configRoot(), provider);
    try {
      if (await router.hasKey?.(provider)) {
        options.signal?.throwIfAborted();
        markReused(provider);
        options.notify(`${provider}: connected`);
        continue;
      }
    } catch (error) { await stopIfRefused(error); rememberFailure(error); }
    let triedLocalVault = false;
    const directory = options.directory ?? configRoot();
    if (isVaultProvider(provider)) {
      let vaulted: Awaited<ReturnType<typeof readVaultGrant>>;
      try { vaulted = await readVaultGrant(provider, directory); }
      catch (error) { rememberFailure(error); }
      if (vaulted) {
        triedLocalVault = true;
        if (await isDeadGrant(directory, provider, vaulted)) {
          options.notify(`${provider}: saved local vault key is marked dead; skipping`);
        } else {
          try {
            if (router.addVerifiedGrant) await router.addVerifiedGrant(provider, { base_url: vaulted.base_url, token: vaulted.token });
            else await router.addGrant(provider, { base_url: vaulted.base_url, token: vaulted.token });
            options.signal?.throwIfAborted();
            await clearDeadKeys(directory, provider).catch(() => {});
            markReused(provider);
            options.notify(`${provider}: connected through local Grunt vault`);
            continue;
          } catch (error) {
            if (error instanceof GrantVerificationError) {
              options.signal?.throwIfAborted();
              options.notify(`${provider}: local vault key could not be verified as free with top-ups disabled; falling back to Squire`);
            } else {
              await stopIfRefused(error);
              const status = rejectedStatus(error);
              if (isKeyAuthRejection(error) || status !== undefined) {
                await recordDeadKey(directory, provider, { grant: vaulted, ...(status !== undefined ? { httpStatus: status } : {}) }).catch(() => {});
              }
              if (!status) rememberFailure(error);
              else { options.signal?.throwIfAborted(); options.notify(`${provider}: local vault key rejected (HTTP ${status})`); }
            }
          }
        }
      }
    }
    const matching = async (includeDeadReferences = false) => {
      const all = await squire.credentials.list();
      const list = all.filter(c => sameService(c, provider) && c.auth_strategy !== 'username_password' && apiKeyField(c, provider));
      if (includeDeadReferences) return list;
      const staged = squire.stagedGrant?.(provider);
      const alive: Credential[] = [];
      for (const c of list) {
        if (await isDeadReference(directory, provider, c.reference, { stagedGrant: staged })) continue;
        alive.push(c);
      }
      return alive;
    };
    const connect = async (credentials: Credential[], newlyCaptured = false) => {
      for (const credential of credentials) {
        options.signal?.throwIfAborted();
        let materialized = false;
        let resolved: Awaited<ReturnType<typeof resolveSquireGrant>> | undefined;
        try {
          const resolveGrant = () => resolveSquireGrant(provider, credential.reference, squire, {
            directory,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.background !== undefined ? { background: options.background } : {}),
            ...(options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {}),
            ...(options.stageExport ? { stageExport: true } : {}),
            notify: options.notify
          });
          resolved = isVaultProvider(provider)
            ? await trackVault(provider, directory, resolveGrant, tracker)
            : await resolveGrant();
          if (!newlyCaptured && await isDeadGrant(directory, provider, resolved)) {
            options.notify(`${provider}: saved key is marked dead; skipping`);
            continue;
          }
          // Only a key this run newly exported or captured into the vault may be removed again on failure.
          materialized = (newlyCaptured || !isLocalVaultReference(credential.reference)) && resolved.storedInVault;
          const stagedGrant = squire.stagedGrant?.(provider);
          const stagedCapture = stagedGrant !== undefined && credentialFingerprint(stagedGrant) === credentialFingerprint(resolved);
          const keyField = apiKeyField(credential, provider);
          const secretPlaceholder = credential.field_names.length > 1 && keyField ? `\${SECRET.${keyField}}` : '${SECRET}';
          const context: GrantContext = { reference: credential.reference, secretPlaceholder };
          if (router.addVerifiedGrant) await router.addVerifiedGrant(provider, { base_url: resolved.base_url, token: resolved.token }, context);
          else if (resolved.exported || stagedCapture) await router.addGrant(provider, { base_url: resolved.base_url, token: resolved.token }, { ...(resolved.exported ? { exported: true } : {}), ...(stagedCapture ? { staged: true } : {}) });
          else await router.addGrant(provider, { base_url: resolved.base_url, token: resolved.token });
          options.signal?.throwIfAborted();
          await clearDeadKeys(directory, provider).catch(() => {});
          if (!newlyCaptured) markReused(provider);
          options.notify(resolved.transport === 'direct'
            ? `${provider}: connected through local Grunt vault`
            : `${provider}: connected through Squire grant`);
          return true;
        } catch (error) {
          if (materialized && isVaultProvider(provider)
            && !(error instanceof SourceError && error.code === 'quota')
            && !transientFailure(error)) {
            await trackVault(provider, directory, () => deleteVaultEntry(provider, directory), tracker).catch(() => {});
          }
          if (error instanceof GrantVerificationError) {
            options.signal?.throwIfAborted();
            options.notify(materialized
              ? `${provider}: exported key failed free/top-up verification`
              : `${provider}: saved key failed free/top-up verification`);
            rememberFailure(error);
            continue;
          }
          await stopIfRefused(error);
          const status = rejectedStatus(error);
          if (resolved && (isKeyAuthRejection(error) || status !== undefined)) {
            await recordDeadKey(directory, provider, { grant: resolved, reference: credential.reference, ...(status !== undefined ? { httpStatus: status } : {}) }).catch(() => {});
          }
          if (!status) rememberFailure(error);
          else { options.signal?.throwIfAborted(); options.notify(`${provider}: saved key rejected (HTTP ${status})`); }
        }
      }
      options.signal?.throwIfAborted();
      if (inconclusive) throw inconclusive.error;
      return false;
    };
    const saved = (await matching()).filter(c => !(triedLocalVault && isLocalVaultReference(c.reference)));
    if (await connect(saved)) continue;
    if (saved.length) options.notify(`${provider}: no saved key works; opening the provider site to capture working access`);
    const runProvision = async () => {
      const result = await squire.runs.start({ service: provider, plan: 'free', project_name: 'grunt', category: 'ai', cost_cents: 0, recurrence: 'none', idempotency_key: `grunt-free-${provider}` });
      if (result.decision === 'reject') throw setupStopped(`Squire refused ${provider} signup; setup stopped`, result.reason);
      if (result.decision === 'needs_approval' || result.ownerAction) {
        const ownerReason = (result.reason ? classifyOwnerActionStop(result.reason) : undefined) ?? 'approval required';
        ownerActions.set(provider, ownerReason);
        drop(provider, result.reason ?? ownerReason, result.diagnostic);
        return;
      }
      if (result.decision === 'drop') {
        const ownerReason = result.reason ? classifyOwnerActionStop(result.reason) : undefined;
        if (ownerReason) ownerActions.set(provider, ownerReason);
        drop(provider, result.reason, result.diagnostic);
        return;
      }
      let state = result.run.state;
      let reason = result.reason;
      let diagnostic = result.diagnostic;
      let runOwnerAction = false;
      const deadline = Date.now() + 120000;
      while (!['completed', 'failed', 'rejected', 'dropped'].includes(state) && Date.now() < deadline) {
        const run = await squire.runs.get(result.run.id); state = run.state; reason = run.reason ?? reason; diagnostic = run.diagnostic ?? diagnostic;
        if (run.ownerAction) runOwnerAction = true;
        if (run.approval_url || state === 'awaiting_approval') { runOwnerAction = true; state = 'dropped'; break; }
        if (!['completed', 'dropped', 'failed', 'rejected'].includes(state)) await delay(1000);
      }
      if (!['completed', 'failed', 'rejected', 'dropped'].includes(state)) await squire.runs.timeout?.(result.run.id);
      if (state === 'failed' || state === 'rejected') throw setupStopped(`Squire could not provision ${provider}; setup stopped`, reason);
      if (state !== 'completed') {
        const ownerReason = (reason ? classifyOwnerActionStop(reason) : undefined) ?? (runOwnerAction ? 'approval required' : undefined);
        if (ownerReason) ownerActions.set(provider, ownerReason);
        drop(provider, reason ?? ownerReason, diagnostic);
        return;
      }
      if (!await connect(await matching(true), true)) { drop(provider, 'No working provider access was created'); return; }
    };
    if (squire.withStagedCapture) await squire.withStagedCapture(provider, runProvision);
    else await runProvision();
  }
  return { pending, dropped, reused, ownerActions, dropReasons };
}

async function setupCompatibleApi(adapter: DeclarativeAdapter, squire: SetupSquire, options: {
  directory: string; registry: Registry; notify(line: string): void; signal: AbortSignal | undefined; background?: boolean; exportToVault?: boolean;
  onAccessReused?: (id: string) => void;
  tracker?: SignupAttemptRollbackTracker;
  skipPreflight?: boolean;
}): Promise<'reused' | void> {
  const { id } = adapter;
  const { directory, registry, signal } = options;
  const tracker = options.tracker ?? currentAttemptTracker();
  const { receipt, billingChecks } = adapter.declarative.compatibleApi!;
  if (!isVaultProvider(id)) throw new Error(`Unsupported vault provider ${id}`);
  const source = new DeclarativeApi(id, { directory, adapter: () => adapter, registry: () => registry });
  const staged = receipt?.allowPreviousCredential === true;
  const loadReceipt = () => receipt ? readGrantReceipt(id, receipt, directory).catch(() => undefined) : undefined;
  const isQuota = (error: unknown) => error instanceof SourceError && error.code === 'quota';
  let limited = false;
  let stale: string | undefined;
  const fingerprint = credentialFingerprint;
  const file = join(directory, `${id}.json`);
  const locked = <T>(task: () => Promise<T>) => withNamedLock(directory, `${id}-publish`, task);
  const probe = async (client: Source, ms: number) => {
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);
    await client.complete({ model: id, cwd: directory, messages: [{ role: 'user', content: 'Reply with one word: ready' }],
      tools: [], stream: false, maxTokens: 16 }, deadline);
    deadline.throwIfAborted();
  };
  const hasKey = async () => {
    const vaulted = billingChecks ? await readVaultGrant(id, directory).catch(() => undefined) : undefined;
    if (vaulted) {
      const saved = await loadReceipt();
      if (!saved || fingerprint(saved) !== fingerprint(vaulted)) return false;
    }
    if (!await source.available(signal)) return false;
    if (!staged) return true;
    const installed = await loadReceipt();
    try { await probe(source, source.availabilityTimeoutMs ?? 30000); return true; }
    catch (error) {
      signal?.throwIfAborted();
      if (isQuota(error)) limited = true;
      if (limited || transientFailure(error)) throw error;
      stale = installed && fingerprint(installed);
      return false;
    }
  };
  const addGrant = async (_provider: string, input: FreeApiGrant, context?: { exported?: boolean; staged?: boolean }) => {
    const grant = validateProviderGrant(input);
    if (!receipt) {
      const candidate = new DeclarativeApi(id, { directory, adapter: () => adapter, registry: () => registry, loadGrant: async () => grant });
      let transientError: unknown;
      try { await probe(candidate, 60000); }
      catch (error) {
        signal?.throwIfAborted();
        if (transientFailure(error) && !context?.staged) transientError = error;
        else if (!isQuota(error)) throw error;
      } finally { await candidate.close(); }
      if (context?.staged) {
        await trackVault(id, directory, () => writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory), tracker);
        await trackFile(file, () => removePrivateFile(file), tracker);
        return;
      }
      const vaulted = await readVaultGrant(id, directory).catch(() => undefined);
      if (vaulted && fingerprint(vaulted) === fingerprint(grant)) await trackFile(file, () => removePrivateFile(file), tracker);
      else await trackFile(file, () => writeDeclarativeProviderGrant(id, grant, directory), tracker);
      if (transientError) throw transientError;
      return;
    }
    if (!staged) throw new GrantVerificationError(`${id} requires a verified grant`);
    const proof = { ...grant, ...newGrantProof(adapter, grant) };
    // Stage a receipt that accepts both verified credentials before swapping the vault entry.
    const install = () => locked(async () => {
      const vaulted = await readVaultGrant(id, directory).catch(() => undefined);
      if (!vaulted && context?.staged) {
        await trackVault(id, directory, () => writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory), tracker);
      } else if (vaulted && fingerprint(vaulted) !== fingerprint(grant)) {
        if ((!context?.exported && !context?.staged) || vaulted.source === 'env') {
          throw new Error(`${id} key verified, but the local Grunt vault holds a different ${id} key; the installed key was kept. Rerun setup with vault export enabled and approve the Squire passkey export, or review it with usegrunt vault`);
        }
        const installed = await loadReceipt();
        const previous = installed && fingerprint(installed) === fingerprint(vaulted) ? vaulted : undefined;
        await trackFile(file, () => writeGrantReceipt(id, receipt, proof, directory, { replacement: previous ? { previous } : {} }), tracker);
        await trackVault(id, directory, () => writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory), tracker);
      }
      await trackFile(file, () => writeGrantReceipt(id, receipt, proof, directory), tracker);
      const saved = await loadReceipt();
      if (!saved || fingerprint(saved) !== fingerprint(grant)) throw new Error(`${id} key verified but the daemon cannot load it; review the ${id} entry with usegrunt vault`);
    });
    const candidate = new DeclarativeApi(id, { directory, adapter: () => adapter, registry: () => registry, loadGrant: async () => proof });
    try { await probe(candidate, 60000); }
    catch (error) {
      signal?.throwIfAborted();
      if (isQuota(error) && !limited) { await install(); limited = true; }
      else if (!isQuota(error) && stale && !limited) {
        await locked(async () => {
          const current = await loadReceipt();
          if (current && fingerprint(current) === stale) await trackFile(file, () => removePrivateFile(file), tracker);
        });
      }
      throw error;
    } finally { await candidate.close(); }
    await install();
  };
  const addVerifiedGrant = receipt && billingChecks ? async (_provider: string, grant: FreeApiGrant, context?: GrantContext) => {
    let transport: 'direct' | 'egress' = 'egress';
    try { validateDirectOrigin(id, grant.base_url); transport = 'direct'; } catch { /* Squire egress grant. */ }
    const caller = squire as SetupSquire & Partial<Pick<BrowserSquire, 'call'>>;
    const proof = await verifyBillingGrant(adapter, grant, { ...context, transport, registry,
      ...(caller.call ? { squire: { call: caller.call.bind(caller) } } : {}),
      ...(signal ? { signal } : {})
    });
    const checked = checkGrantProof(adapter, grant, proof);
    const candidate = new DeclarativeApi(id, { directory, adapter: () => adapter, registry: () => registry, loadGrant: async () => checked });
    try { await probe(candidate, 60000); }
    catch (error) {
      signal?.throwIfAborted();
      if (!isQuota(error)) throw error;
    } finally { await candidate.close(); }
    if (transport === 'direct') {
      const vaulted = await readVaultGrant(id, directory).catch(() => undefined);
      if (!vaulted || (vaulted.source !== 'env' && fingerprint(vaulted) !== fingerprint(grant))) {
        await trackVault(id, directory, () => writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory), tracker);
      }
    }
    await trackFile(file, () => writeGrantReceipt(id, receipt, checked, directory), tracker);
  } : undefined;
  try {
    const result = await setupProviders(squire, { hasKey, addGrant, ...(addVerifiedGrant ? { addVerifiedGrant } : {}) }, {
      ...options, providers: [id], ...(staged ? { stageExport: true } : {}), ...(tracker ? { tracker } : {})
    });
    if (result.ownerActions.has(id)) throw new SetupOwnerAction(result.ownerActions.get(id)!);
    if (result.dropped.length) throw new Error(`${id} setup incomplete; rerun usegrunt setup`);
    return result.reused.includes(id) ? ('reused' as const) : undefined;
  } finally { await source.close(); }
}

type ObjectValue = Record<string, unknown>;
// The registry entry for a drive: by id, else by its signup host (a setup may
// drive under a vault service name that differs from the registry id).
function registryEntry(registry: Registry, provider: string, url: string | undefined) {
  const host = (value: string | undefined) => { try { return value ? new URL(value).hostname.replace(/^www\./, '') : undefined; } catch { return undefined; } };
  return registry.adapters.find(a => a.id === provider) ?? registry.adapters.find(a => host(a.signup) !== undefined && host(a.signup) === host(url));
}
const utcMinuteKeyName = (now = new Date()) => `grunt-${now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}`;
export function squireStore(service: string, registry: Registry = bundledRegistry) {
  if (service === 'gemini') return GEMINI_STORE;
  const builtin = [POLLINATIONS_STORE, BEATAPI_STORE, IFM_STORE].find(store => store.service === service);
  if (builtin) return builtin;
  const entry = resolveRegistryMigrations(registry).adapters.find(adapter => adapter.id === service
    || isDeclarativeAdapter(adapter) && adapter.declarative.vaultService === service);
  return isDeclarativeAdapter(entry) ? declarativeSquireStore(entry) : undefined;
}

const GRUNT_FREE_LABELED_PROVIDERS = new Set<VaultProvider>([
  'kenari', 'numes', 'goedel', 'crowllm', 'fikra', 'openference', 'darus', 'aperture-ai', 'millionseek', 'ifm'
]);

const SIGNUP_AUTH_ORIGINS: Record<string, readonly string[]> = {
  'mistral-vibe': ['https://v2.auth.mistral.ai'],
  numes: ['https://auth.numes.ai'],
  zro: ['https://accounts.zro.moonmath.ai'],
};

export const FREE_PLAN_ONLY = 'Only free access is wanted. Never start a purchase, upgrade or paid trial.';
export const PROVIDER_HINTS = 'Provider hints for a new signup. Skip steps already completed for an existing account. ';

export function squireEnvironment() {
  const home = gruntEnv('SQUIRE_HOME'), xdg = gruntEnv('SQUIRE_XDG_CONFIG_HOME');
  return {
      ...buildGruntSquireEnv(process.env),
      ...(home ? { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } : {}),
      ...(xdg ? { XDG_CONFIG_HOME: xdg } : {}),
      TRUSTY_SQUIRE_AGENT_IDENTITY: 'grunt setup',
  };
}
export class BrowserSquire implements SetupSquire {
  constructor(private options: {
    directory?: string;
    background?: boolean | undefined;
    signal?: AbortSignal;
    registry?: () => Registry;
    signedUp?: (id: string, ok: boolean) => void;
    signupRuntime?: SignupRuntime;
    squireOptions?: SquireResolutionOptions;
    onBrokerStart?: () => void;
    onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
  } = {}) {
    this.models = new SignupModels(this.directory, () => this.options.registry?.() ?? bundledRegistry);
  }
  private get directory() { return this.options.directory ?? configRoot(); }
  get connectState(): 'existing' | 'installed' { return this.connectionState; }
  // Hints follow the synced registry, as provider routes do.
  useRegistry(registry: () => Registry) { this.options.registry = registry; }
  // Reports when a provider's browser work queues behind the browser limit
  // and when it gets a slot, so setup can show waiting until it starts.
  onBrowserQueue(observer: ((provider: string, state: 'waiting' | 'started') => void) | undefined) { this.browserObserver = observer; }
  private browserObserver: ((provider: string, state: 'waiting' | 'started') => void) | undefined;
  signupFailure(provider: string) { return this.failures.get(provider); }
  /** Squire's own stop detail for the last dropped signup, for GRUNT_SETUP_DEBUG. */
  signupFailureDetail(provider: string) { return this.failureDetails.get(provider); }
  private readonly models: SignupModels;
  private openSession: OpenSignupBrowser | undefined;
  private openVault: Awaited<ReturnType<typeof connectSignupBrowser>>['openVault'];
  private remoteVault: ReturnType<NonNullable<typeof this.openVault>> | undefined;
  private connectionState: 'existing' | 'installed' = 'existing';
  private capturedInMemory = new Map<string, InMemoryCapturedGrant>();
  private stagedProviders = new Map<string, number>();
  private stageGeminiCapture = false;
  stagedGrant(provider: string) {
    const normalized = vaultProviderForService(provider) ?? provider;
    const entry = this.capturedInMemory.get(normalized) ?? this.capturedInMemory.get(provider);
    return entry ? { base_url: entry.base_url, token: entry.token } : undefined;
  }
  async withStagedCapture<T>(provider: string, work: () => Promise<T>): Promise<T> {
    const normalized = vaultProviderForService(provider) ?? provider;
    const keys = [...new Set([provider, normalized])];
    for (const key of keys) this.stagedProviders.set(key, (this.stagedProviders.get(key) ?? 0) + 1);
    try { return await work(); }
    finally {
      for (const key of keys) {
        const next = (this.stagedProviders.get(key) ?? 1) - 1;
        if (next > 0) this.stagedProviders.set(key, next);
        else {
          this.stagedProviders.delete(key);
          this.capturedInMemory.delete(key);
        }
      }
      this.metadata = undefined;
    }
  }
  private services = new Map<string, AbortController>();
  private browserActive = 0;
  private browserQueue: { grant(): void }[] = [];
  private failures = new Map<string, string>();
  private failureDetails = new Map<string, string>();
  // Only the browser receives the values of supplied facts, such as device codes.
  private signupFacts = new Map<string, Record<string, string>>();
  private signupEmailResolved: { value: string | undefined } | undefined;
  private signupEmailLookup: {
    promise: Promise<string | undefined>;
    controller: AbortController;
    waiters: Set<AbortSignal>;
  } | undefined;
  private pending = new Map<string, Promise<Run>>();
  private closed = false;
  private shutdown = new AbortController();
  private get signal() { return this.options.signal ? AbortSignal.any([this.options.signal, this.shutdown.signal]) : this.shutdown.signal; }
  private connection: Promise<void> | undefined;
  private metadata: Promise<Credential[]> | undefined;
  private grants = new Map<string, Promise<{ base_url: string; token: string }>>();
  private localVaultSummary(provider: VaultProvider, origin: string) {
    const store = squireStore(provider, this.options.registry?.());
    const service = store?.service ?? provider;
    const label = store?.label ?? (GRUNT_FREE_LABELED_PROVIDERS.has(provider) ? 'Grunt Free' : 'grunt');
    const primaryHost = new URL(origin).hostname;
    const extraHosts = providerAllowedRequestOrigins(provider).map(item => new URL(item).hostname);
    return {
      service,
      label,
      reference: localVaultReference(provider),
      allowed_hosts: [...new Set([primaryHost, ...extraHosts])],
      field_names: ['api_key'],
      auth_strategy: 'api_key'
    };
  }
  async call(name: string, args: ObjectValue): Promise<ObjectValue> {
    if (name === 'list_credentials') {
      const entries = await listVaultEntries(this.directory).catch(() => []);
      const byReference = new Map(entries.map(entry => {
        const summary = this.localVaultSummary(entry.provider, entry.origin);
        return [summary.reference, summary] as const;
      }));
      for (const extra of this.capturedInMemory.values()) {
        const summary = isVaultProvider(extra.provider)
          ? this.localVaultSummary(extra.provider, extra.base_url)
          : {
              service: extra.provider,
              label: extra.label,
              reference: localVaultReference(extra.provider),
              allowed_hosts: [...extra.allowed_hosts],
              field_names: ['api_key'],
              auth_strategy: 'api_key'
            };
        byReference.set(summary.reference, summary);
      }
      const summaries = [...byReference.values()];
      const filter = typeof args.service === 'string'
        ? [args.service.trim().toLowerCase()]
        : Array.isArray(args.service)
          ? args.service.filter((item): item is string => typeof item === 'string').map(item => item.trim().toLowerCase())
          : undefined;
      const credentials = filter
        ? summaries.filter(item => filter.includes(item.service.toLowerCase()))
        : summaries;
      if (!this.openVault) return { credentials };
      const remote = await this.callRemoteVault(name, args).catch(error => {
        this.signal.throwIfAborted();
        if (isSquireUpgradeOrProfileError(error)) throw error;
        return undefined;
      });
      return { credentials: [...credentials, ...(Array.isArray(remote?.credentials) ? remote.credentials : [])] };
    }
    if (name === 'grant_app_access') {
      const reference = typeof args.reference === 'string' ? args.reference : '';
      const providerId = parseLocalVaultReference(reference);
      if (!providerId) {
        if (this.openVault && reference.startsWith('vault://') && !isLocalVaultReference(reference)) {
          return { ...await standingSquireGrant(this.directory, reference, (tool, input) => this.callRemoteVault(tool, input)) };
        }
        throw new Error('No local Grunt vault credential matches the requested reference');
      }
      const inMemory = this.capturedInMemory.get(providerId);
      if (inMemory) {
        return { base_url: inMemory.base_url, token: inMemory.token };
      }
      if (isVaultProvider(providerId)) {
        const vaulted = await readVaultGrant(providerId, this.directory);
        if (!vaulted) throw new Error(`No stored local Grunt vault key for ${providerId}`);
        return { base_url: vaulted.base_url, token: vaulted.token };
      }
      throw new Error(`No captured credential available for ${providerId}`);
    }
    if (name === 'fetch_credential' || name === 'use_credential') {
      if (this.openVault && (args.action === 'resume' || typeof args.reference === 'string' && !isLocalVaultReference(args.reference))) {
        return this.callRemoteVault(name, args);
      }
      return { status: 'refused', reason: 'Signup stores captured keys directly in Grunt local vault' };
    }
    throw new Error(`Unsupported local signup operation: ${name}`);
  }
  private async callRemoteVault(name: string, args: ObjectValue) {
    this.signal.throwIfAborted();
    if (!this.openVault) throw new Error('Squire vault is unavailable');
    const vault = await (this.remoteVault ??= this.openVault().catch(error => {
      this.remoteVault = undefined;
      throw error;
    }));
    return vault.call(name, args);
  }
  private async browserSlot(signal: AbortSignal, provider?: string): Promise<() => void> {
    signal.throwIfAborted();
    const release = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.browserActive--;
        this.browserQueue.shift()?.grant();
      };
    };
    if (this.browserActive < BROWSER_CONCURRENCY) {
      this.browserActive++;
      return release();
    }
    if (provider) this.browserObserver?.(provider, 'waiting');
    return new Promise((resolve, reject) => {
      const entry = { grant: () => {
        signal.removeEventListener('abort', cancelled);
        this.browserActive++;
        if (provider) this.browserObserver?.(provider, 'started');
        resolve(release());
      } };
      const cancelled = () => {
        const index = this.browserQueue.indexOf(entry);
        if (index !== -1) this.browserQueue.splice(index, 1);
        signal.removeEventListener('abort', cancelled);
        reject(new Error('Provider signup cancelled'));
      };
      this.browserQueue.push(entry);
      signal.addEventListener('abort', cancelled, { once: true });
      if (signal.aborted) cancelled();
    });
  }
  async cancelSignup(provider: string): Promise<void> {
    // Cancel only the currently active drive for this provider; never leave a
    // pre-aborted controller behind that would poison a subsequent attempt.
    const controller = this.services.get(provider);
    if (controller) controller.abort(new Error('Provider signup cancelled'));
    await this.pending.get(provider)?.catch(() => {});
  }
  private raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Provider signup cancelled'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => { reject(signal.reason ?? new Error('Provider signup cancelled')); };
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); }
      );
    });
  }
  private async resolveSignupEmail(signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    if (this.signupEmailResolved) return this.signupEmailResolved.value;
    let lookup = this.signupEmailLookup;
    if (!lookup || lookup.controller.signal.aborted) {
      const controller = new AbortController();
      const chooserSignal = AbortSignal.any([this.signal, controller.signal]);
      const waiters = new Set<AbortSignal>();
      const created: NonNullable<typeof this.signupEmailLookup> = {
        controller,
        waiters,
        promise: readSignupEmail(this.openSession!, chooserSignal).then(value => {
          if (!chooserSignal.aborted) this.signupEmailResolved = { value };
          return value;
        }).finally(() => {
          if (this.signupEmailLookup === created) this.signupEmailLookup = undefined;
        })
      };
      created.promise.catch(() => {});
      this.signupEmailLookup = created;
      lookup = created;
    }
    lookup.waiters.add(signal);
    const onAbort = () => {
      lookup!.waiters.delete(signal);
      if (lookup!.waiters.size === 0) {
        if (this.signupEmailLookup === lookup) this.signupEmailLookup = undefined;
        lookup!.controller.abort(signal.reason ?? new Error('Provider signup cancelled'));
      }
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await this.raceAbort(lookup.promise, signal);
    } finally {
      signal.removeEventListener('abort', onAbort);
      lookup.waiters.delete(signal);
    }
  }
  connect(): Promise<void> {
    return this.connection ??= this.connectOnce().catch(error => { this.connection = undefined; throw error; });
  }
  private async connectOnce() {
    const connect = this.options.signupRuntime?.connect ?? connectSignupBrowser;
    try {
      const connected = await connect({
        directory: this.directory,
        signal: this.signal,
        noHuman: this.options.background === true || gruntEnv('SETUP_NO_HUMAN') === '1',
        ...(this.options.onBrokerStart ? { onBrokerStart: this.options.onBrokerStart } : {}),
        ...(this.options.onSignInOpen ? { onSignInOpen: this.options.onSignInOpen } : {}),
        ...(this.options.squireOptions ? { options: this.options.squireOptions } : {}),
      });
      this.openSession = this.options.signupRuntime?.openSession ?? connected.openSession;
      this.openVault = connected.openVault;
      this.connectionState = connected.state;
    } catch (error) {
      this.signal.throwIfAborted();
      if (error instanceof SquireNativeCrashError) throw error;
      const raw = error instanceof Error ? error.message : String(error);
      const ownerReason = classifyOwnerActionStop(raw);
      if (ownerReason) throw new SetupOwnerAction(ownerReason, raw);
      const reason = connectionReason(redactVaultSecrets(raw));
      const wrapped = new Error(`Could not connect Grunt to Trusty Squire${reason ? `: ${reason}` : ''}`);
      if (error !== null && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
        (wrapped as Error & { code?: string }).code = (error as { code: string }).code;
      }
      throw wrapped;
    }
  }
  credentials = {
    list: async (): Promise<Credential[]> => {
      const list = await (this.metadata ??= this.call('list_credentials', { fields: 'summary' }).then(result => {
        if (!Array.isArray(result.credentials)) throw new Error('Squire did not return vault metadata');
        const entries = result.credentials as Credential[];
        return entries;
      }).catch(error => { this.metadata = undefined; throw error; }));
      return structuredClone(list);
    },
    grant: async (reference: string) => {
      let grant = this.grants.get(reference);
      if (!grant) {
        grant = this.grant(reference).then(result => {
          if (!isLocalVaultReference(reference)) this.grants.delete(reference);
          return result;
        }, error => {
          this.grants.delete(reference);
          throw error;
        });
        this.grants.set(reference, grant);
      }
      return grant;
    }
  };
  private async grant(reference: string) {
    const result = await this.call('grant_app_access', { reference });
    if (typeof result.base_url !== 'string' || typeof result.token !== 'string' || !result.token) throw new Error('Squire returned no app grant');
    const url = new URL(result.base_url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Squire returned an invalid grant endpoint');
    return { base_url: result.base_url, token: result.token };
  }
  private parseExportResult(result: ObjectValue): SquireCredentialExportResult {
    if (result.status === 'credential_fetched' && result.fields && typeof result.fields === 'object' && !Array.isArray(result.fields)) {
      return { status: 'credential_fetched', fields: result.fields as Record<string, unknown> };
    }
    if (result.status === 'approval_pending' && typeof result.approval_id === 'string' && typeof result.approval_url === 'string') {
      return {
        status: 'approval_pending',
        approval_id: result.approval_id,
        approval_url: result.approval_url,
        ...(typeof result.expires_at === 'string' ? { expires_at: result.expires_at } : {})
      };
    }
    return { status: 'refused', reason: setupReason(result.reason, result.status) || 'credential export refused' };
  }
  async startCredentialExport(reference: string, options: { field?: string; reason?: string } = {}): Promise<SquireCredentialExportResult> {
    const result = await this.call('fetch_credential', {
      action: 'start',
      reference,
      ...(options.field ? { field: options.field } : {}),
      reason: options.reason ?? 'Store provider API key in local Grunt vault for direct HTTPS calls'
    });
    return this.parseExportResult(result);
  }
  async resumeCredentialExport(approvalId: string): Promise<SquireCredentialExportResult> {
    const result = await this.call('fetch_credential', { action: 'resume', approval_id: approvalId });
    return this.parseExportResult(result);
  }
  /**
   * Exports a captured credential from Squire (after Squire's passkey approval)
   * directly into Grunt's private mode-0600 local vault pinned to the provider's
   * allowed HTTPS origin. Never logs or echoes the secret value.
   */
  async materializeDirectVaultGrant(
    provider: VaultProvider,
    reference: string,
    options: {
      directory?: string;
      origin?: string;
      field?: string;
      reason?: string;
      onApproval?: (info: { approvalId: string; approvalUrl: string }) => Promise<void> | void;
      waitForApproval?: boolean;
      pollIntervalMs?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
      stage?: boolean;
    } = {}
  ): Promise<{ base_url: string; token: string }> {
    const origin = validateDirectOrigin(provider, options.origin ?? defaultProviderOrigin(provider));
    const signal = options.signal ? AbortSignal.any([options.signal, this.shutdown.signal]) : this.shutdown.signal;
    signal.throwIfAborted();
    let exported = await this.startCredentialExport(reference, {
      ...(options.field ? { field: options.field } : {}),
      ...(options.reason ? { reason: options.reason } : {})
    });
    if (exported.status === 'approval_pending') {
      if (options.waitForApproval === false) {
        throw new SetupOwnerAction('approval required', `Squire passkey approval required to export ${provider} key. Run: usegrunt vault export ${provider}`);
      }
      await options.onApproval?.({ approvalId: exported.approval_id, approvalUrl: exported.approval_url });
      const deadline = Date.now() + (options.timeoutMs ?? 120000);
      const interval = Math.max(50, options.pollIntervalMs ?? 2000);
      const approvalId = exported.approval_id;
      while (exported.status === 'approval_pending' && Date.now() < deadline) {
        signal.throwIfAborted();
        await delay(interval, undefined, { signal });
        exported = await this.resumeCredentialExport(approvalId);
      }
    }
    if (exported.status !== 'credential_fetched') {
      const reason = exported.status === 'refused' ? exported.reason : 'passkey approval timed out';
      throw new Error(`Could not export ${provider} key to local Grunt vault (${reason})`);
    }
    const secret = extractCredentialSecret(exported.fields, provider);
    if (!secret) throw new Error(`Squire returned no usable API key field for ${provider}`);
    const targetDirectory = options.directory ?? configRoot();
    if (!options.stage) {
      await trackVault(provider, targetDirectory, () => writeVaultEntry(provider, { api_key: secret, origin, source: 'squire' }, targetDirectory));
    }
    return { base_url: origin, token: secret };
  }

  async signup(service: string, url: string, goal: string, facts?: Record<string, string>, signal?: AbortSignal): Promise<void> {
    if (facts) this.signupFacts.set(service, facts);
    try {
      const result = await this.drive(service, url, goal, signal);
      if (result.reason === SIGNUP_CAPTCHA_REQUIRED) throw new SignupCaptchaRequired();
      if (result.ownerAction || result.decision === 'needs_approval') {
        throw new SetupOwnerAction(result.reason ?? 'owner verification required');
      }
      if (result.run.state !== 'completed') throw new SetupFailure(result.reason ?? 'browser could not continue');
    } finally { this.signupFacts.delete(service); }
  }
  async captureGeminiKey(url: string, goal: string, signal?: AbortSignal) {
    const provider = 'gemini';
    if (this.stageGeminiCapture) throw new SetupFailure('gemini: signup is already in progress');
    this.stageGeminiCapture = true;
    this.capturedInMemory.delete(provider);
    try {
      await this.signup(provider, url, goal, undefined, signal);
      const grant = this.capturedInMemory.get(provider);
      if (!grant) throw new SetupFailure(`${provider}: signup completed without capturing a key`);
      return grant;
    } finally {
      this.capturedInMemory.delete(provider);
      this.stageGeminiCapture = false;
    }
  }
  private drive(provider: string, url?: string, goal?: string, attemptSignal?: AbortSignal): Promise<Run> {
    if (this.closed) return Promise.reject(new Error('Squire setup is closed'));
    if (attemptSignal?.aborted) return Promise.reject(attemptSignal.reason ?? new Error('Provider signup cancelled'));
    const existing = this.pending.get(provider);
    if (existing) return existing;
    const controller = new AbortController();
    this.services.set(provider, controller);
    const serviceSignal = AbortSignal.any([
      this.signal,
      controller.signal,
      ...(attemptSignal ? [attemptSignal] : [])
    ]);
    const pending = (async () => {
      const currentRegistry = this.options.registry?.() ?? bundledRegistry;
      const resolvedUrl = url ?? registryEntry(currentRegistry, provider, undefined)?.signup ?? PROVIDERS[provider];
      const id = registryEntry(currentRegistry, provider, resolvedUrl)?.id ?? provider;
      if (isRegistryRetired(currentRegistry, id)) throw new Error(`${id}: free offer is retired`);
      await assertProviderNotRefused(this.options.directory ?? configRoot(), id);
      serviceSignal.throwIfAborted();
      this.failures.delete(provider);
      this.failureDetails.delete(provider);
      const result = await this.driveOnce(provider, resolvedUrl, goal, serviceSignal);
      if (!serviceSignal.aborted) this.options.signedUp?.(id, result.run.state === 'completed');
      return result;
    })();
    this.pending.set(provider, pending);
    return pending.finally(() => {
      this.pending.delete(provider);
      if (this.services.get(provider) === controller) this.services.delete(provider);
    });
  }
  private async driveOnce(provider: string, url: string | undefined, goal: string | undefined, service: AbortSignal): Promise<Run> {
    const currentRegistry = this.options.registry?.() ?? bundledRegistry;
    const resolvedEntry = registryEntry(resolveRegistryMigrations(currentRegistry), provider, url);
    const canonicalId = resolvedEntry?.id ?? provider;
    const dropped = (reason: string, options: { ownerAction?: true; detail?: string } = {}): Run => {
      this.failures.set(provider, reason);
      this.failureDetails.set(provider, options.detail ?? reason);
      if (canonicalId !== provider) {
        this.failures.set(canonicalId, reason);
        this.failureDetails.set(canonicalId, options.detail ?? reason);
      }
      return {
        run: { id: provider, state: 'dropped' },
        decision: 'drop',
        reason,
        ...(options.ownerAction ? { ownerAction: true as const } : {})
      };
    };
    if (!url) return dropped('No signup URL configured');
    const registry = currentRegistry;
    const entry = resolvedEntry;
    const compatible = isDeclarativeAdapter(entry) ? entry.declarative.compatibleApi : undefined;
    const expectsKey = (!goal || /\b(?:capture\b.*\bkey|api[_ ]?key)\b/i.test(goal))
      && !['freepi', 'nous', 'livekit', 'mistral-vibe', 'perch'].includes(provider);
    const normalized = vaultProviderForService(provider) ?? provider;
    const replacingKey = expectsKey && (await hasDeadKey(this.directory, provider)
      || (normalized !== provider && await hasDeadKey(this.directory, normalized)));
    const replacementKeyNames: string[] = [];
    if (replacingKey) {
      for (const credential of await this.credentials.list().catch(() => [])) {
        if (sameService(credential, provider) && credential.label && !/^default$/i.test(credential.label.trim())
          && await isDeadReference(this.directory, provider, credential.reference)) replacementKeyNames.push(credential.label.trim());
      }
    }
    const desired = goal ?? [
      `Sign in to ${provider} or create a free account.`,
      compatible?.setup?.oauth === 'github' ? 'Use GitHub sign-in for the free account.' : 'Prefer Google sign-in.',
      replacingKey ? 'Create a fresh API key for grunt. The previously saved key was rejected.'
        : 'Capture an existing visible API key if available. Create one free API key named grunt when needed.',
      replacementKeyNames.length ? 'Rotate only the exact rejected key when the site permits only one key.' : 'Keep existing keys unchanged.',
    ].join(' ');
    const hints = [entry?.hints, isDeclarativeAdapter(entry) ? entry.declarative.setupInstructions : undefined]
      .filter(hint => hint && !desired.includes(hint)).join(' ');
    const instruction = [desired, hints && PROVIDER_HINTS + hints, SIGNUP_CONSENTS, FREE_PLAN_ONLY].filter(Boolean).join(' ');
    const origins = new Set<string>();
    const addOrigin = (value: string) => {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) return;
      origins.add(parsed.origin);
      if (parsed.protocol === 'https:' && parsed.hostname.startsWith('www.')) {
        parsed.hostname = parsed.hostname.slice(4);
        origins.add(parsed.origin);
      }
    };
    addOrigin(url);
    if (entry?.signup) addOrigin(entry.signup);
    if (isDeclarativeAdapter(entry)) addOrigin(entry.declarative.baseUrl);
    const release = await this.browserSlot(service, provider);
    const signal = AbortSignal.any([service, AbortSignal.timeout(goal ? 600000 : 120000)]);
    try {
      await this.raceAbort(this.connect(), signal);
      signal.throwIfAborted();
      const signupFacts = this.signupFacts.get(provider);
      const requestedEmail = signupFacts?.account_email ?? gruntEnv('SIGNUP_EMAIL');
      const configuredEmail = signupEmailAddress(requestedEmail);
      if (requestedEmail?.trim() && !configuredEmail) {
        throw new SetupRefusal('Signup email address is invalid', 'Signup email address is invalid');
      }
      const email = configuredEmail ?? await this.resolveSignupEmail(signal);
      signal.throwIfAborted();
      const activeTracker = currentAttemptTracker();
      const recorded = new Set<string>();
      const browser = await this.openSession!({
        url,
        ...(this.options.background !== undefined ? { background: this.options.background } : {}),
        signal,
        captureDestination: { kind: 'caller_sink', sink: {
          store: async record => {
            signal.throwIfAborted();
            if (!origins.has(record.origin) || record.kind !== 'api_key' || record.name !== provider || !expectsKey) {
              throw new Error('Capture did not match the provider signup');
            }
            const token = extractCredentialSecret(record.fields, normalized);
            const origin = isVaultProvider(normalized) ? defaultProviderOrigin(normalized)
              : isDeclarativeAdapter(entry) ? entry.declarative.baseUrl : new URL(url).origin;
            if (replacingKey && token && await isDeadGrant(this.directory, provider, { base_url: origin, token })) {
              throw new Error('The captured key was already rejected by the provider');
            }
            const stageInMemory = this.stagedProviders.has(provider) || this.stagedProviders.has(normalized)
              || (provider === 'gemini' && this.stageGeminiCapture);
            const persist = () => persistCapturedCredential({
              provider, directory: this.directory, registry, fallbackUrl: url,
              credential: { kind: 'api_key', fields: record.fields, service: provider, url: record.origin },
              stageInMemory,
              ...(isVaultProvider(normalized) ? { stagedMeta: this.localVaultSummary(normalized, defaultProviderOrigin(normalized)) } : {}),
              storeInMemory: grant => { this.capturedInMemory.set(grant.provider, grant); },
            });
            const captured = !stageInMemory && isVaultProvider(normalized)
              ? await trackVault(normalized, this.directory, persist, activeTracker)
              : activeTracker
                ? await activeTracker.trackFile(this.directory, persist)
                : await persist();
            if (!captured) throw new Error('The browser did not capture a provider key');
            this.metadata = undefined;
            this.grants.delete(localVaultReference(normalized));
            recorded.add(record.operationId);
            return { entryId: localVaultReference(normalized), stored: true };
          },
          reconcile: async operationId => recorded.has(operationId)
            ? { entryId: localVaultReference(normalized), stored: true } : null,
        } },
      });
      try {
        const result = await driveSignupBrowser({
          browser, provider, directory: this.directory, signal, expectsKey, providerOrigins: origins, goal: instruction,
          signinOrigins: new Set(SIGNUP_AUTH_ORIGINS[provider] ?? []),
          ...(compatible?.setup?.oauth ? { oauth: compatible.setup.oauth } : {}),
          replacementKeyNames,
          ...(email ? { signupEmail: email } : {}),
          facts: { key_name: 'grunt', ...signupFacts, ...(email ? { account_email: email } : {}), plan: 'free',
            project_name: signupFacts?.key_name ?? 'grunt' },
          choose: (request, caller) => this.models.choose(request, caller),
          ...(!this.options.background ? { onSlow: (phase, file) => console.error(
            `${provider} signup is still ${phase}.${file ? ` Diagnostic file ${JSON.stringify(file)}` : ''}`) } : {}),
        });
        if (result.refused) throw await recordProviderRefusal(this.directory, entry?.id ?? provider, new Error('provider account banned'));
        if (result.stopped) {
          const ownerReason = classifyOwnerActionStop(result.stopped);
          if (ownerReason) return dropped(ownerReason, { ownerAction: true, detail: result.stopped });
          return dropped(result.stopped);
        }
        if (result.captured && gruntEnv('SETUP_DEBUG') === '1') console.error(`grunt signup: ${provider} captured an API key`);
        return { run: { id: provider, state: 'completed' }, decision: 'silent' };
      } finally {
        await browser.close({ signal: AbortSignal.timeout(10000) }).catch(() => {});
      }
    } catch (error) {
      service.throwIfAborted();
      if (isAccountRefusal(error)) throw error;
      const reason = setupFailureReason(error);
      const ownerReason = isOwnerActionError(error) ? (classifyOwnerActionStop(reason) ?? reason) : classifyOwnerActionStop(reason);
      if (ownerReason) return dropped(ownerReason, { ownerAction: true, detail: error instanceof Error ? error.message : reason });
      return dropped(reason);
    } finally { release(); }
  }
  runs = {
    timeout: async (provider: string, url = PROVIDERS[provider]) => {
      const active = this.services.get(provider);
      if (!this.signal.aborted && !active?.signal.aborted) {
        const id = registryEntry(this.options.registry?.() ?? bundledRegistry, provider, url)?.id ?? provider;
        this.options.signedUp?.(id, false);
      }
      await this.cancelSignup(provider);
    },
    start: async (input: ProvisionInput) => {
      const entry = resolveRegistryMigrations(this.options.registry?.() ?? bundledRegistry).adapters.find(adapter => adapter.id === input.service);
      if (isDeclarativeAdapter(entry) && entry.declarative.compatibleApi?.setup?.keyName === 'utc-minute') {
        this.signupFacts.set(input.service, { key_name: utcMinuteKeyName() });
      }
      try { return await this.drive(input.service as Provider); }
      finally { this.signupFacts.delete(input.service); }
    },
    get: async (id: string) => { const result = await this.drive(id as Provider); return { state: result.run.state, ...(result.approval_url ? { approval_url: result.approval_url } : {}), ...(result.reason ? { reason: result.reason } : {}), ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}), ...(result.ownerAction ? { ownerAction: true as const } : {}) }; }
  };
  async close() {
    this.closed = true;
    this.shutdown.abort();
    await Promise.allSettled(this.pending.values());
    this.capturedInMemory.clear();
    await Promise.all([this.models.close(), this.remoteVault?.then(vault => vault.close(), () => {})]);
  }
}

export async function bootstrapKilo(
  squire: SetupSquire,
  directory: string,
  notify: (line: string) => void,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; onAccessReused?: (id: string) => void; tracker?: SignupAttemptRollbackTracker; skipPreflight?: boolean } = {}
): Promise<'reused' | void> {
  const tracker = options.tracker ?? currentAttemptTracker();
  const kiloGrantPath = join(directory, 'kilo.json');
  const result = await setupProviders(squire, {
    addGrant: async (_provider, grant) => {
      const validated = validateProviderGrant(grant);
      await verifyKiloGrant(validated, options);
      let directOrigin: string | undefined;
      try { directOrigin = validateDirectOrigin('kilo', validated.base_url); } catch { /* Squire egress grant. */ }
      if (directOrigin) {
        await trackVault('kilo', directory, () => writeVaultEntry('kilo', { api_key: validated.token, origin: directOrigin, source: 'squire' }, directory), tracker);
        await trackFile(kiloGrantPath, () => removePrivateFile(kiloGrantPath), tracker);
      } else {
        await trackFile(kiloGrantPath, () => writePrivateProviderGrant('kilo', validated, directory), tracker);
        // Remove any dead local vault entry so the verified egress grant is read.
        const vaulted = await readVaultGrant('kilo', directory).catch(() => undefined);
        if (vaulted && await isDeadGrant(directory, 'kilo', vaulted)) {
          await trackVault('kilo', directory, () => deleteVaultEntry('kilo', directory), tracker).catch(() => {});
        }
      }
      await clearDeadKeys(directory, 'kilo').catch(() => {});
    }
  }, {
    providers: ['kilo'],
    notify,
    directory,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onAccessReused ? { onAccessReused: options.onAccessReused } : {}),
    ...(tracker ? { tracker } : {}),
    ...(options.skipPreflight ? { skipPreflight: true } : {})
  });
  if (result.ownerActions.has('kilo')) throw new SetupOwnerAction(result.ownerActions.get('kilo')!);
  if (result.dropped.length) throw new SetupFailure('no verified Kilo credential');
  return result.reused.includes('kilo') ? ('reused' as const) : undefined;
}

export async function setup(notify = console.log, providers: string[] = [], options: { squire?: SetupSquire; signal?: AbortSignal; directory?: string; background?: boolean; connect?: () => Promise<void>; upgradeBeatAPI?: boolean; registry?: () => Registry; exportToVault?: boolean; force?: boolean; onAccessReused?: (id: string) => void; skipPreflight?: boolean; tracker?: SignupAttemptRollbackTracker } = {}) {
  const location = options.directory ?? configRoot();
  const currentRegistry = resolveRegistryMigrations(options.registry?.() ?? bundledRegistry);
  if (!options.skipPreflight) {
    const retired = providers.find(provider => disabledAdapters.has(provider));
    if (retired) throw new Error(`${retired} routing is disabled. Run: usegrunt status`);
    const ended = providers.find(id => isRegistryRetired(currentRegistry, id));
    if (ended) throw new Error(`${ended}: free offer is retired. Run: usegrunt status`);
  }
  const unsupported = providers.find(id => !isSupportedRuntimeAdapter(id, currentRegistry));
  if (unsupported) throw new Error('Choose a supported Grunt provider. Run: usegrunt --help');
  if (options.force) {
    for (const provider of providers) await clearProviderRefusal(location, provider);
  } else if (!options.skipPreflight) {
    // A provider that refused this account gets no new signup until the person
    // clears the refusal with `usegrunt add <provider> --force`.
    const refused: string[] = [];
    for (const provider of providers) {
      if (await readProviderRefusal(location, provider)) refused.push(provider);
    }
    if (refused.length) {
      if (refused.length === providers.length) await assertProviderNotRefused(location, refused[0]!);
      for (const provider of refused) notify(`${provider}: skipped; it refused this account. Run usegrunt add ${provider} --force to retry`);
      providers = providers.filter(id => !refused.includes(id));
    }
  }
  if (!options.skipPreflight) {
    const extraPolicies = registryDataSharingPolicies(currentRegistry);
    const optedOut = dataSharingPolicies(providers, extraPolicies).filter(policy => !dataSharingAccepted(policy.provider, extraPolicies));
    if (optedOut.length) throw new Error(`${optedOut.map(policy => policy.name).join(', ')} data sharing is off (GRUNT_SETUP_NO_DATA_SHARING=1)`);
  }
  const tracker = options.tracker ?? currentAttemptTracker();
  const owned = options.squire ? undefined : new BrowserSquire({ directory: location, ...(options.signal ? { signal: options.signal } : {}), background: options.background, ...(options.registry ? { registry: options.registry } : {}) });
  if (options.squire instanceof BrowserSquire && options.registry) options.squire.useRegistry(options.registry);
  const squire = options.squire ?? owned!;
  const ensureConnected = async () => { if (options.connect) await options.connect(); else await owned?.connect(); };
  const signalOpt = options.signal ? { signal: options.signal } : {};
  const reusedIds = new Set<string>();
  const emitReused = (id: string) => {
    if (reusedIds.has(id)) return;
    reusedIds.add(id);
    options.onAccessReused?.(id);
  };
  const reuseOpt = options.onAccessReused ? { onAccessReused: emitReused } : {};
  const recordReuse = (id: string, result: unknown) => {
    if (result === 'reused') emitReused(id);
  };
  const consume = async (id: string, task: () => Promise<unknown>) => {
    if (!providers.includes(id)) return;
    recordReuse(id, await task());
    providers = providers.filter(provider => provider !== id);
  };
  try {
    for (const provider of [...providers]) {
      const declarative = currentRegistry.adapters.find(adapter => adapter.id === provider) ?? bundledDeclarativeEntry(provider);
      if (provider === 'gemini' && declarative?.signup) {
        const signupUrl = declarative.signup;
        const result = await setupGemini(signupUrl, {
          directory: location, notify,
          signup: async goal => {
            const capture = (squire as SetupSquire & Partial<Pick<BrowserSquire, 'captureGeminiKey'>>).captureGeminiKey;
            if (!capture) throw new Error(`${provider} requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
            await ensureConnected();
            return capture.call(squire, signupUrl, goal);
          },
          ...(options.background !== undefined ? { background: options.background } : {}),
          ...signalOpt
        });
        recordReuse(provider, result);
        providers = providers.filter(id => id !== provider);
      } else if (isDeclarativeAdapter(declarative) && declarative.declarative.anonymousGateway === 'kilo') {
        await verifyKiloAccess({ registry: () => currentRegistry, pinned: declarative, ...signalOpt });
        notify(`${declarative.declarative.name ?? provider}: exact free access verified; no account or API key required`);
        providers = providers.filter(id => id !== provider);
      } else if (isDeclarativeAdapter(declarative) && declarative.declarative.compatibleApi?.accountPath) {
        recordReuse(provider, await setupAccountPath(declarative, { directory: location, notify, ...signalOpt }));
        providers = providers.filter(id => id !== provider);
      } else if (isDeclarativeAdapter(declarative) && !declarative.declarative.compatibleApi) {
        recordReuse(provider, await setupDeclarativeApi(declarative, {
          directory: location, squire, notify, registry: () => currentRegistry, background: options.background ?? false,
          connect: ensureConnected, ...signalOpt
        }));
        providers = providers.filter(id => id !== provider);
      } else if (isDeclarativeAppAdapter(declarative)) {
        recordReuse(provider, await setupDeclarativeApp(declarative, {
          directory: location,
          squire: squire as SetupSquire & Partial<Pick<BrowserSquire, 'signup' | 'cancelSignup'>>,
          notify,
          background: options.background ?? false,
          ...(provider === 'opencode' ? { verifyAccess: (signal: AbortSignal) => verifyOpenCode(
            openCodeApp(location, undefined, () => currentRegistry), AbortSignal.any([signal, AbortSignal.timeout(120000)])) } : {}),
          ...(options.force ? { force: true } : {}),
          connect: ensureConnected, ...signalOpt
        }));
        providers = providers.filter(id => id !== provider);
      }
    }
    const standaloneHandlers: [string, () => Promise<unknown>][] = [
      ['antseed-vikey', () => setupAntseedVikey({ directory: location, notify, ...signalOpt })],
      ['kilo', async () => {
        await verifyKiloAccess({ registry: () => currentRegistry, ...signalOpt });
        notify('Kilo: free model access verified; no account or API key required');
      }],
      ['ifm', () => setupIfm({ directory: location, squire, notify, background: options.background ?? false, connect: ensureConnected, ...signalOpt })],
      ['freepi', () => setupFreePi({
        directory: location,
        squire: {
          signup: async (service, url, instructions, facts) => {
            const signup = (squire as SetupSquire & Partial<Pick<BrowserSquire, 'signup'>>).signup;
            if (!signup) throw new Error(`Free-Pi requires browser-capable Trusty Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
            await ensureConnected();
            // The device code is a fact Squire types; dropping it left the field empty.
            await signup.call(squire, service, url, instructions, facts);
          }
        },
        notify, background: options.background ?? false, ...signalOpt
      })],
      ['nous', () => setupNous({
        directory: location, notify, background: options.background ?? false,
        squire: squire as SetupSquire & Pick<BrowserSquire, 'signup'>,
        connect: async () => { if (options.connect) await options.connect(); else if (owned) await owned.connect(); else if (squire instanceof BrowserSquire) await squire.connect(); },
        ...signalOpt
      })],
      ['numes', () => setupNumes({ directory: location, squire, notify, background: options.background ?? false, connect: ensureConnected, ...signalOpt })],
      ['crowllm', () => setupCrowLLM({ directory: location, squire, notify, background: options.background ?? false, connect: ensureConnected, ...signalOpt })]
    ];
    for (const [id, task] of standaloneHandlers) await consume(id, task);

    const browser = squire as SetupSquire & Pick<BrowserSquire, 'signup' | 'call' | 'cancelSignup'>;
    const hybridSetups = { pollinations: setupPollinations, beatapi: setupBeatAPI, perch: setupPerch } as const;
    // Pollinations and Perch retain reuse-only background checks here;
    // BeatAPI can provision missing access while preserving its earlier receipt.
    if (options.background) {
      for (const provider of ['pollinations', 'beatapi', 'perch'] as const) {
        await consume(provider, () => hybridSetups[provider]({
          directory: location, squire: browser, background: true, notify, ...signalOpt
        }));
      }
    }
    if (!providers.length) return {};
    await owned?.connect();
    options.signal?.throwIfAborted();
    for (const provider of ['pollinations', 'beatapi', 'perch'] as const) {
      await consume(provider, async () => {
        if (typeof browser.signup !== 'function') throw new Error(`${provider} signup requires a browser-capable Squire client. Run: ${SQUIRE_CONNECT_COMMAND}`);
        return hybridSetups[provider]({
          directory: location, squire: browser, notify, ...signalOpt,
          ...(provider !== 'perch' && options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {}),
          ...(provider === 'beatapi' && options.upgradeBeatAPI ? { upgradeExisting: true } : {})
        });
      });
    }
    const nativeBrowserSetups = [
      ['livekit', 'LiveKit', setupLiveKit],
      ['mistral-vibe', 'Mistral Vibe', setupMistralVibe]
    ] as const;
    for (const [provider, label, runSetup] of nativeBrowserSetups) {
      await consume(provider, async () => {
        if (typeof browser.signup !== 'function') throw new Error(`${label} native signup requires a browser-capable Squire client. Run: ${SQUIRE_CONNECT_COMMAND}`);
        return runSetup({ directory: location, squire: browser, notify, ...signalOpt });
      });
    }
    const compatible = providers.map(id => currentRegistry.adapters.find(entry => entry.id === id) ?? bundledDeclarativeEntry(id))
      .filter(isDeclarativeAdapter).filter(entry => entry.declarative.compatibleApi?.setup);
    const setupOrder = ({ declarative }: DeclarativeAdapter) =>
      declarative.compatibleApi?.billingChecks ? 0 : declarative.compatibleApi?.receipt ? 1 : 2;
    for (const entry of compatible.sort((a, b) => setupOrder(a) - setupOrder(b))) {
      await consume(entry.id, () => setupCompatibleApi(entry, squire, {
        directory: location, registry: currentRegistry, notify, signal: options.signal, ...reuseOpt,
        ...(options.background !== undefined ? { background: options.background } : {}),
        ...(options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {}),
        ...(tracker ? { tracker } : {}),
        ...(options.skipPreflight ? { skipPreflight: true } : {})
      }));
    }
    if (!providers.length) return {};
    await consume('nvidia', async () => {
      const source = new Nvidia({ directory: location });
      const nvidiaGrantPath = join(location, 'nvidia.json');
      try {
        const result = await setupProviders(squire, {
          hasKey: async provider => provider === 'nvidia' && await source.available(),
          addGrant: async (provider, grant, context) => {
            if (provider !== 'nvidia') throw new Error('Unexpected NVIDIA credential');
            const candidate = new Nvidia({ directory: location, loadGrant: async () => grant });
            try {
              if (!await candidate.available(options.signal)) {
                throw new SourceError('logged_out', 'NVIDIA key failed authenticated catalog verification', undefined, undefined, { httpStatus: 401 });
              }
            } finally { await candidate.close(); }
            if (context?.staged) {
              await trackVault('nvidia', location, () => writeVaultEntry('nvidia', { api_key: grant.token, origin: validateDirectOrigin('nvidia', grant.base_url), source: 'squire' }, location), tracker);
              await trackFile(nvidiaGrantPath, () => removePrivateFile(nvidiaGrantPath), tracker);
              return;
            }
            const vaulted = await readVaultGrant('nvidia', location).catch(() => undefined);
            if (vaulted && vaulted.base_url === grant.base_url && vaulted.token === grant.token) {
              await trackFile(nvidiaGrantPath, () => removePrivateFile(nvidiaGrantPath), tracker);
            } else {
              await trackFile(nvidiaGrantPath, () => writeNvidiaGrant(grant, location), tracker);
            }
          }
        }, {
          providers: ['nvidia'], notify, directory: location, ...signalOpt, ...reuseOpt,
          ...(options.background !== undefined ? { background: options.background } : {}),
          ...(options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {}),
          ...(tracker ? { tracker } : {}),
          ...(options.skipPreflight ? { skipPreflight: true } : {})
        });
        if (result.ownerActions.has('nvidia')) throw new SetupOwnerAction(result.ownerActions.get('nvidia')!);
        if (result.dropped.length) throw new Error('NVIDIA setup incomplete; rerun usegrunt setup');
        return result.reused.includes('nvidia') ? ('reused' as const) : undefined;
      } finally { await source.close(); }
    });
    if (providers.length) throw new Error(`Setup is unavailable for ${providers.join(', ')}. Run: usegrunt status`);
    return {};
  } catch (error) {
    if (error instanceof Error && !('cmd' in error)) throw error;
    throw new Error('Provider setup failed; run npx usegrunt setup again');
  } finally { await owned?.close(); }
}
