import { POLLINATIONS_STORE } from './pollinations-setup.js';
import { BEATAPI_STORE } from './beatapi-setup.js';
import { IFM_STORE } from './ifm-setup.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { recoverSignupAnswer } from './signup-answer.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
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
import { isLocalVaultReference, localVaultReference, parseLocalVaultReference, resolveSquireGrant, readGrantReceipt, validateProviderGrant, writeDeclarativeProviderGrant, writeGrantReceipt, writePrivateProviderGrant } from './provider-grant.js';
import type { FreeApiGrant } from './free-api.js';
import { assertProviderNotRefused, clearProviderRefusal, isAccountRefusal, isAccountRefusalText, readProviderRefusal, recordProviderRefusal } from './provider-refusal.js';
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
import {
  ensureEmbeddedSignupSession,
  guardedSignupChoice,
  SIGNUP_CONSENTS,
  isSignupConfigError,
  openEmbeddedSignupSession,
  signupAgentResult,
  signupAgentTools,
  vaultProviderForService,
  writeId
} from './signup-mcp.js';
import type {
  EmbeddedSignupRuntime,
  InMemoryCapturedGrant,
  ManagedEmbeddedSignupSession,
  SignupAgent,
  SignupCeremonyOpenInfo,
  SignupSession,
  SignupTypeInput
} from './signup-mcp.js';
import type { SquireResolutionOptions } from './squire-client-path.js';
import { SetupRefusal, setupFailureReason, signupOperatorUnavailable } from './setup-failure.js';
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
function pageWords(result: ObjectValue | undefined): string | undefined {
  const observation = object(result?.observation);
  if (typeof observation.dom !== 'string' || (Array.isArray(observation.safe_table) && observation.safe_table.length)) return;
  let text = observation.dom;
  try {
    const body = object(JSON.parse(text));
    text = [body.detail, body.message, body.error].find(value => typeof value === 'string') ?? text;
  } catch { /* Plain page text. */ }
  return setupReason(text).slice(0, 300) || undefined;
}
// A provider can return its refusal as an error code in the page URL, which the
// page renders as text the control map omits (Openference: /login?error=account_suspended).
function showsAccountRefusal(result: ObjectValue | undefined): boolean {
  const urls = [object(result?.observation).url, result?.url].filter((value): value is string => typeof value === 'string' && URL.canParse(value));
  return [result?.reason, pageWords(result), ...urls.flatMap(url => [...new URL(url).searchParams.values()])]
    .some(value => typeof value === 'string' && isAccountRefusalText(value));
}
function setupStopped(message: string, ...values: unknown[]): Error {
  const reason = setupReason(...values);
  return new Error(reason ? `${message}: ${reason}` : message);
}
// Connection diagnostics are untrusted child output. Redact before truncating.
function connectionReason(value: string): string {
  return redactVaultSecrets(value)
    .replace(/[A-Za-z0-9_+/-]{32,}={0,2}/g, '[redacted]')
    .replace(/\p{Cc}|\p{Cf}/gu, ' ').replace(/\s+/g, ' ').trim();
}
export class SetupFailure extends Error {}

// The provider's own HTTP 401 or 403 to a request with the saved key.
const rejectedStatus = (error: unknown) => error instanceof SourceError && [401, 403].includes(error.diagnostics?.httpStatus ?? 0) ? error.diagnostics!.httpStatus : undefined;
// A provider fault (HTTP 5xx, network error or timeout) says nothing about the key.
const transientFailure = (error: unknown) => error instanceof Error && error.name === 'TimeoutError' || error instanceof SourceError && (error.code === 'timeout'
  || error.code === 'upstream' && (error.diagnostics?.httpStatus === undefined || error.diagnostics.httpStatus >= 500));

export async function setupProviders(squire: SetupSquire, router: { addGrant(platform: string, grant: { base_url: string; token: string }, context?: { exported?: boolean; staged?: boolean }): Promise<void>; addVerifiedGrant?(platform: string, grant: { base_url: string; token: string }, context?: GrantContext): Promise<void>; hasKey?(platform: string): Promise<boolean> }, options: { providers: Provider[]; notify: (line: string) => void; signal?: AbortSignal | undefined; directory?: string; background?: boolean; exportToVault?: boolean; stageExport?: boolean; onAccessReused?: (id: string) => void } ) {
  const pending: string[] = [];
  const dropped: string[] = [];
  const drop = (provider: string, reason?: string, diagnostic?: SquireDiagnostic) => {
    const safe = [setupReason(reason), diagnostic && squireWords(diagnostic)].filter(Boolean).join('; ');
    options.notify(`${provider}: dropped; Squire cannot complete signup automatically${safe ? `: ${safe}` : ''}`);
    dropped.push(provider);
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
    await assertProviderNotRefused(options.directory ?? configRoot(), provider);
    try {
      if (await router.hasKey?.(provider)) {
        options.signal?.throwIfAborted();
        options.onAccessReused?.(provider);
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
      if (squire instanceof BrowserSquire) squire.recordCredentialBaseline(all);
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
          resolved = await resolveSquireGrant(provider, credential.reference, squire, {
            directory,
            ...(options.signal ? { signal: options.signal } : {}),
            ...(options.background !== undefined ? { background: options.background } : {}),
            ...(options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {}),
            ...(options.stageExport ? { stageExport: true } : {}),
            notify: options.notify
          });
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
          options.notify(resolved.transport === 'direct'
            ? `${provider}: connected through local Grunt vault`
            : `${provider}: connected through Squire grant`);
          return true;
        } catch (error) {
          if (materialized && isVaultProvider(provider)
            && !(error instanceof SourceError && error.code === 'quota')
            && !transientFailure(error)) {
            await deleteVaultEntry(provider, directory).catch(() => {});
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
      if (result.decision === 'needs_approval' || result.decision === 'drop') { drop(provider, result.reason, result.diagnostic); return; }
      let state = result.run.state;
      let reason = result.reason;
      let diagnostic = result.diagnostic;
      const deadline = Date.now() + 120000;
      while (!['completed', 'failed', 'rejected', 'dropped'].includes(state) && Date.now() < deadline) {
        const run = await squire.runs.get(result.run.id); state = run.state; reason = run.reason ?? reason; diagnostic = run.diagnostic ?? diagnostic;
        if (run.approval_url || state === 'awaiting_approval') { state = 'dropped'; break; }
        if (!['completed', 'dropped', 'failed', 'rejected'].includes(state)) await delay(1000);
      }
      if (!['completed', 'failed', 'rejected', 'dropped'].includes(state)) await squire.runs.timeout?.(result.run.id);
      if (state === 'failed' || state === 'rejected') throw setupStopped(`Squire could not provision ${provider}; setup stopped`, reason);
      if (state !== 'completed') { drop(provider, reason, diagnostic); return; }
      if (!await connect(await matching(true), true)) { drop(provider, 'No working provider access was created'); return; }
    };
    if (squire.withStagedCapture) await squire.withStagedCapture(provider, runProvision);
    else await runProvision();
  }
  return { pending, dropped };
}

async function setupCompatibleApi(adapter: DeclarativeAdapter, squire: SetupSquire, options: {
  directory: string; notify(line: string): void; signal: AbortSignal | undefined; background?: boolean; exportToVault?: boolean;
  onAccessReused?: (id: string) => void;
}) {
  const { id } = adapter;
  const { directory, signal } = options;
  const { receipt, billingChecks } = adapter.declarative.compatibleApi!;
  if (!isVaultProvider(id)) throw new Error(`Unsupported vault provider ${id}`);
  const source = new DeclarativeApi(id, { directory, adapter: () => adapter });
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
      const candidate = new DeclarativeApi(id, { directory, adapter: () => adapter, loadGrant: async () => grant });
      let transientError: unknown;
      try { await probe(candidate, 60000); }
      catch (error) {
        signal?.throwIfAborted();
        if (transientFailure(error) && !context?.staged) transientError = error;
        else if (!isQuota(error)) throw error;
      } finally { await candidate.close(); }
      if (context?.staged) {
        await writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory);
        await rm(file, { force: true });
        return;
      }
      const vaulted = await readVaultGrant(id, directory).catch(() => undefined);
      if (vaulted && fingerprint(vaulted) === fingerprint(grant)) await rm(file, { force: true });
      else await writeDeclarativeProviderGrant(id, grant, directory);
      if (transientError) throw transientError;
      return;
    }
    if (!staged) throw new GrantVerificationError(`${id} requires a verified grant`);
    const proof = { ...grant, ...newGrantProof(adapter, grant) };
    // Stage a receipt that accepts both verified credentials before swapping the vault entry.
    const install = () => locked(async () => {
      const vaulted = await readVaultGrant(id, directory).catch(() => undefined);
      if (!vaulted && context?.staged) {
        await writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory);
      } else if (vaulted && fingerprint(vaulted) !== fingerprint(grant)) {
        if ((!context?.exported && !context?.staged) || vaulted.source === 'env') {
          throw new Error(`${id} key verified, but the local Grunt vault holds a different ${id} key; the installed key was kept. Rerun setup with vault export enabled and approve the Squire passkey export, or review it with usegrunt vault`);
        }
        const installed = await loadReceipt();
        const previous = installed && fingerprint(installed) === fingerprint(vaulted) ? vaulted : undefined;
        await writeGrantReceipt(id, receipt, proof, directory, { replacement: previous ? { previous } : {} });
        await writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory);
      }
      await writeGrantReceipt(id, receipt, proof, directory);
      const saved = await loadReceipt();
      if (!saved || fingerprint(saved) !== fingerprint(grant)) throw new Error(`${id} key verified but the daemon cannot load it; review the ${id} entry with usegrunt vault`);
    });
    const candidate = new DeclarativeApi(id, { directory, adapter: () => adapter, loadGrant: async () => proof });
    try { await probe(candidate, 60000); }
    catch (error) {
      signal?.throwIfAborted();
      if (isQuota(error) && !limited) { await install(); limited = true; }
      else if (!isQuota(error) && stale && !limited) {
        await locked(async () => {
          const current = await loadReceipt();
          if (current && fingerprint(current) === stale) await rm(file, { force: true });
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
    const proof = await verifyBillingGrant(adapter, grant, { ...context, transport,
      ...(caller.call ? { squire: { call: caller.call.bind(caller) } } : {}),
      ...(signal ? { signal } : {})
    });
    const checked = checkGrantProof(adapter, grant, proof);
    const candidate = new DeclarativeApi(id, { directory, adapter: () => adapter, loadGrant: async () => checked });
    try { await probe(candidate, 60000); }
    catch (error) {
      signal?.throwIfAborted();
      if (!isQuota(error)) throw error;
    } finally { await candidate.close(); }
    if (transport === 'direct') {
      const vaulted = await readVaultGrant(id, directory).catch(() => undefined);
      if (!vaulted || (vaulted.source !== 'env' && fingerprint(vaulted) !== fingerprint(grant))) {
        await writeVaultEntry(id, { api_key: grant.token, origin: validateDirectOrigin(id, grant.base_url), source: 'squire' }, directory);
      }
    }
    await writeGrantReceipt(id, receipt, checked, directory);
  } : undefined;
  try {
    const result = await setupProviders(squire, { hasKey, addGrant, ...(addVerifiedGrant ? { addVerifiedGrant } : {}) }, {
      ...options, providers: [id], ...(staged ? { stageExport: true } : {})
    });
    if (result.dropped.length) throw new Error(`${id} setup incomplete; rerun usegrunt setup`);
  } finally { await source.close(); }
}

function oauthRetry(result: Record<string, unknown>) {
  return /retry oauth[ _-]login/i.test(String(result.reason))
    || result.outcome === 'not_attempted' || object(result.oauth).outcome === 'not_attempted';
}
type ObjectValue = Record<string, unknown>;
// The registry entry for a drive: by id, else by its signup host (a setup may
// drive under a vault service name that differs from the registry id).
function registryEntry(registry: Registry, provider: string, url: string | undefined) {
  const host = (value: string | undefined) => { try { return value ? new URL(value).hostname.replace(/^www\./, '') : undefined; } catch { return undefined; } };
  return registry.adapters.find(a => a.id === provider) ?? registry.adapters.find(a => host(a.signup) !== undefined && host(a.signup) === host(url));
}
const utcMinuteKeyName = (now = new Date()) => `grunt-${now.toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-')}`;
// A text field that names the key being created. A bare name needs a key page.
function keyNameField(label: string, url: unknown) {
  const field = label.replace(/\([^)]*\)/g, ' ').replace(/[\s_-]+/g, ' ').trim().toLowerCase();
  if (/^(?:(?:api )?(?:key|token) )?(?:alias|label)$|^(?:api )?(?:key|token) name$/.test(field)) return true;
  return field === 'name' && typeof url === 'string' && URL.canParse(url) && /key|token/i.test(new URL(url).pathname);
}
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

interface InProcessSignupClient {
  callTool(
    request: { name: string; arguments?: ObjectValue },
    _schema?: unknown,
    options?: {
      timeout?: number;
      signal?: AbortSignal;
      provider?: string;
      takeSlotRelease?: () => (() => void) | undefined;
    }
  ): Promise<{ content: { type: string; text?: string }[]; structuredContent?: ObjectValue; isError?: boolean }>;
  listTools(): Promise<{ tools: Tool[] }>;
  close(): Promise<void>;
}

const EMBEDDED_SIGNUP_TOOLS: Tool[] = [
  {
    name: 'operate_drive',
    description: "Run an embedded signup drive in the machine's Trusty Squire broker with local vault capture.",
    inputSchema: { type: 'object', properties: { answer: { type: 'string' }, facts: { type: 'object' } } }
  },
  {
    name: 'operate_click',
    description: 'Click a safe control ref on the live embedded signup page, optionally capturing a revealed or copied key into Grunt local vault.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' }, capture: { type: 'object' } }, required: ['ref'] }
  },
  {
    name: 'operate_extract',
    description: 'Capture a revealed API key from the live embedded signup page directly into Grunt local vault.',
    inputSchema: { type: 'object', properties: { store: { type: 'object' }, capture: { type: 'object' } } }
  },
  {
    name: 'operate_type',
    description: 'Type non-password text into an observed input control ref on the live embedded signup page.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string' }, text: { type: 'string' } }, required: ['ref', 'text'] }
  },
  {
    name: 'operate_navigate',
    description: 'Navigate the live embedded signup session to an http or https URL.',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
  },
  {
    name: 'operate_observe',
    description: 'Observe the live embedded signup page without tearing down the browser session.',
    inputSchema: { type: 'object', properties: {} }
  }
];

// operate_drive rejects a longer goal.
function acceptsSignupConsent(label: string) {
  const text = label.trim();
  const action = /^(?:I )?(?:accept|agree to|consent to|allow|opt in to) (?:the )?(?:optional )?/i;
  return action.test(text) && /^(?:all(?: cookies| \d+)?$|cookies$|terms (?:of (?:service|use)|and conditions)\b|(?:data sharing|model training|retention|memory|observability|marketing)\b)/i.test(text.replace(action, ''));
}
const DRIVE_GOAL_LIMIT = 4000;
// Ends every signup and account-check goal, for every provider: the drive
// model decides from it, with no payment-page stop or host list in Grunt.
export const FREE_PLAN_ONLY = ' Never start a purchase, upgrade or paid trial: only the free plan is wanted.';
// Registry hints script a new signup. An existing account starts mid-way, so
// the drive skips the hint steps it has already done.
export const PROVIDER_HINTS = ' Provider hints for a new signup (page, control, value, in order; for an existing account, skip the steps already done): ';
// Squire's explicit capture stores one revealed textbox/code value, or retries
// an unresolved write by write_id. Only this provider's vault entry is allowed.
// Returns undefined when absent and null when it is not acceptable.
function signupCapture(
  value: unknown,
  provider: string,
  options: { allowClipboard?: boolean; allowWriteId?: boolean } = {}
): ObjectValue | undefined | null {
  if (value === undefined) return undefined;
  const capture = object(value), store = object(capture.store), source = object(capture.source);
  const allowedKeys = options.allowWriteId === false ? ['store', 'source'] : ['store', 'source', 'write_id'];
  if (Object.keys(capture).some(key => !allowedKeys.includes(key)) || store.service !== provider) return null;
  if (capture.write_id !== undefined && (typeof capture.write_id !== 'string' || !writeId.test(capture.write_id))) return null;
  const container = source.container === undefined ? undefined : object(source.container);
  if (container && (!['dialog', 'region'].includes(String(container.role)) || Object.keys(container).some(key => !['role', 'name'].includes(key)))) return null;
  const named = (keys: string[]) => Object.keys(source).every(key => keys.includes(key));
  const role = ['textbox', 'code'].includes(String(source.role)) && named(['role', 'name', 'container']) && (source.name === undefined || typeof source.name === 'string');
  const selector = typeof source.selector === 'string' && source.selector.length > 0 && named(['selector', 'container']);
  const clipboard = options.allowClipboard === true && source.clipboard === true && named(['clipboard']);
  if (!role && !selector && !clipboard) return null;
  return { store, source, ...(typeof capture.write_id === 'string' ? { write_id: capture.write_id } : {}) };
}
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
export function squireEnvironment() {
  const home = gruntEnv('SQUIRE_HOME'), xdg = gruntEnv('SQUIRE_XDG_CONFIG_HOME');
  return {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      ...(home ? { HOME: home, XDG_CONFIG_HOME: join(home, '.config') } : {}),
      ...(xdg ? { XDG_CONFIG_HOME: xdg } : {}),
      TRUSTY_SQUIRE_AGENT_IDENTITY: 'grunt setup'
  };
}
export class BrowserSquire implements SetupSquire {
  constructor(private options: {
    directory?: string;
    background?: boolean | undefined;
    signal?: AbortSignal;
    agent?: SignupAgent;
    registry?: () => Registry;
    signedUp?: (id: string, ok: boolean) => void;
    embeddedRuntime?: EmbeddedSignupRuntime;
    squireOptions?: SquireResolutionOptions;
    onBrokerStart?: () => void;
    onSignInOpen?: (info: SignupCeremonyOpenInfo) => Promise<void> | void;
  } = {}) {
    this.client = this.createEmbeddedClient();
  }
  private get directory() { return this.options.directory ?? configRoot(); }
  get connectState(): 'existing' | 'installed' { return this.connectionState; }
  // Hints follow the synced registry, as provider routes do.
  useRegistry(registry: () => Registry) { this.options.registry = registry; }
  useSignupAgent(agent: SignupAgent | undefined) { if (agent) this.options.agent = agent; else delete this.options.agent; }
  useBatchSignup() { this.batchSignup = true; }
  // Reports when a provider's browser work queues behind the browser limit
  // and when it gets a slot, so setup can show waiting until it starts.
  onBrowserQueue(observer: ((provider: string, state: 'waiting' | 'started') => void) | undefined) { this.browserObserver = observer; }
  private browserObserver: ((provider: string, state: 'waiting' | 'started') => void) | undefined;
  private batchSignup = false;
  signupFailure(provider: string) { return this.failures.get(provider); }
  /** Squire's own stop detail for the last dropped signup, for GRUNT_SETUP_DEBUG. */
  signupFailureDetail(provider: string) { return this.failureDetails.get(provider); }
  private client: InProcessSignupClient;
  private signupSession: SignupSession | undefined;
  private connectionState: 'existing' | 'installed' = 'existing';
  private capturedInMemory = new Map<string, InMemoryCapturedGrant>();
  private capturedThisSession = new Set<string>();
  private hasListedCredentials = false;
  private knownRefs = new Set<string>();
  private preExistingRefs = new Map<string, Set<string>>();
  private preExistingRefsBaselined = new Set<string>();
  private preExistingVaultFingerprint = new Map<string, string>();
  private deadKeyLabels = new Map<string, string[]>();
  recordCredentialBaseline(credentials: readonly Credential[]) {
    this.hasListedCredentials = true;
    for (const item of credentials) if (item.reference) this.knownRefs.add(item.reference);
  }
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
  private embeddedSessions = new Map<string, {
    provider: string;
    url: string;
    goal: string;
    handle: ManagedEmbeddedSignupSession;
  }>();
  private callContext = new AsyncLocalStorage<{ provider?: string; signal?: AbortSignal; queueSignal?: AbortSignal }>();
  private sessions = new Map<string, string>();
  private services = new Map<string, AbortController>();
  private browserActive = 0;
  private browserQueue: { grant(): void }[] = [];
  private initialDriveSignal = new AbortController().signal;
  private finishing = new Map<string, Promise<void>>();
  private failures = new Map<string, string>();
  private failureDetails = new Map<string, string>();
  // Per-signup values the drive may type, such as a one-time device code. Squire's
  // drive types only supplied facts, never values that appear only in goal text.
  private signupFacts = new Map<string, Record<string, string>>();
  private recoveryChoices = new Map<string, Set<string>>();
  private signupWithoutOperator = new Set<string>();
  private retries = new Map<string, number>();
  private pending = new Set<Promise<Run>>();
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
  private hasOpenEmbeddedSession(sessionId: string): boolean {
    const tracked = this.embeddedSessions.get(sessionId);
    return tracked !== undefined && !tracked.handle.closed;
  }
  private createEmbeddedClient(): InProcessSignupClient {
    return {
      listTools: async () => ({ tools: EMBEDDED_SIGNUP_TOOLS }),
      close: async () => {
        const active = [...this.embeddedSessions.values()];
        this.embeddedSessions.clear();
        this.capturedInMemory.clear();
        await Promise.allSettled(active.map(entry => entry.handle.close()));
      },
      callTool: async ({ name, arguments: rawArgs }, _schema, options) => {
        const args = rawArgs ?? {};
        options?.signal?.throwIfAborted();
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
          return { content: [], structuredContent: { credentials } };
        }
        if (name === 'grant_app_access') {
          const reference = typeof args.reference === 'string' ? args.reference : '';
          const providerId = parseLocalVaultReference(reference);
          if (!providerId) {
            throw new Error('No local Grunt vault credential matches the requested reference');
          }
          const inMemory = this.capturedInMemory.get(providerId);
          if (inMemory) {
            return { content: [], structuredContent: { base_url: inMemory.base_url, token: inMemory.token } };
          }
          if (isVaultProvider(providerId)) {
            const vaulted = await readVaultGrant(providerId, this.directory);
            if (!vaulted) throw new Error(`No stored local Grunt vault key for ${providerId}`);
            return { content: [], structuredContent: { base_url: vaulted.base_url, token: vaulted.token } };
          }
          throw new Error(`No captured credential available for ${providerId}`);
        }
        if (name === 'operate_drive') {
          const existingId = typeof args.session_id === 'string' && args.session_id.trim() ? args.session_id.trim() : undefined;
          const tracked = existingId ? this.embeddedSessions.get(existingId) : undefined;
          if (existingId && (!tracked || tracked.handle.closed)) {
            if (tracked) this.embeddedSessions.delete(existingId);
            throw new Error(`Embedded signup session ${existingId} is closed or unavailable`);
          }
          const storeObj = object(args.store);
          const provider = options?.provider
            ?? (typeof args.service === 'string' ? args.service : undefined)
            ?? (typeof storeObj.service === 'string' ? storeObj.service : undefined)
            ?? tracked?.provider
            ?? 'unknown';
          const url = (typeof args.url === 'string' && args.url)
            || tracked?.url
            || registryEntry(this.options.registry?.() ?? bundledRegistry, provider, undefined)?.signup
            || PROVIDERS[provider];
          if (!url) throw new Error(`No signup URL configured for ${provider}`);
          const goal = typeof args.goal === 'string' && args.goal.trim()
            ? args.goal
            : tracked?.goal ?? `Sign up for ${provider} free access and capture an API key.`;
          const rawFacts = object(args.facts);
          const facts = Object.fromEntries(
            Object.entries(rawFacts).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          );
          const answer = typeof args.answer === 'string' && args.answer.trim() ? args.answer.trim() : undefined;
          const sessionId = existingId ?? `embedded:${provider}:${randomUUID()}`;
          let handle: ManagedEmbeddedSignupSession;
          if (tracked) {
            handle = tracked.handle;
          } else {
            // Native and declarative setup can reach the browser without an
            // explicit Squire connection. Connect before opening a provider page.
            if (!this.signupSession) {
              try { await this.connect(); }
              catch (error) {
                options?.signal?.throwIfAborted();
                const reason = setupFailureReason(error);
                throw new SetupRefusal(reason, reason);
              }
            }
            let releaseSlot: (() => void) | undefined;
            const releaseSessionSlot = () => {
              this.embeddedSessions.delete(sessionId);
              const release = releaseSlot;
              releaseSlot = undefined;
              release?.();
            };
            const sessionSignal = provider !== 'unknown' ? this.serviceSignal(provider) : this.signal;
            const vaultTarget = vaultProviderForService(provider);
            const stagedMeta = vaultTarget ? this.localVaultSummary(vaultTarget, defaultProviderOrigin(vaultTarget)) : undefined;
            const stageInMemory = (provider === 'gemini' && this.stageGeminiCapture)
              || this.stagedProviders.has(provider)
              || (vaultTarget !== undefined && this.stagedProviders.has(vaultTarget));
            handle = await openEmbeddedSignupSession(
              {
                provider,
                url,
                ...(Object.keys(facts).length ? { facts } : {}),
                directory: this.directory,
                ...(this.signupSession ? { session: this.signupSession } : {}),
                registry: this.options.registry?.() ?? bundledRegistry,
                signal: sessionSignal,
                ...(stageInMemory ? { stageInMemory: true } : {}),
                ...(stagedMeta ? { stagedMeta: { service: stagedMeta.service, label: stagedMeta.label, allowed_hosts: stagedMeta.allowed_hosts } } : {}),
                storeInMemory: grant => {
                  this.capturedInMemory.set(grant.provider, grant);
                  this.metadata = undefined;
                },
                onCaptured: () => {
                  if (!vaultTarget) this.capturedThisSession.add(provider);
                  this.metadata = undefined;
                },
                onClose: releaseSessionSlot
              },
              this.options.embeddedRuntime
            );
            if (handle.closed) {
              throw new Error('Provider signup cancelled');
            }
            // Keep the browser slot bound to this live embedded session for as
            // long as it holds Grunt's signup turn so paused signups never
            // deadlock behind queued signups waiting on that same turn.
            releaseSlot = options?.takeSlotRelease?.();
            this.embeddedSessions.set(sessionId, { provider, url, goal, handle });
          }
          try {
            const { driveResult } = await handle.drive({
              ...(!tracked ? { url } : {}),
              goal,
              ...(Object.keys(facts).length ? { facts } : {}),
              ...(answer !== undefined ? { answer } : {}),
              ...(typeof args.max_steps === 'number' ? { maxSteps: args.max_steps } : {}),
              ...(typeof args.max_seconds === 'number' ? { maxSeconds: args.max_seconds } : {}),
              ...(options?.signal ? { signal: options.signal } : {})
            });
            if (handle.closed) {
              this.embeddedSessions.delete(sessionId);
              await handle.close();
            }
            return { content: [], structuredContent: { ...driveResult, session_id: sessionId } };
          } catch (error) {
            if (!tracked || handle.closed) {
              this.embeddedSessions.delete(sessionId);
              await handle.close().catch(() => undefined);
            }
            throw error;
          }
        }
        if (name === 'operate_click') {
          const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
          const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
          const tracked = this.embeddedSessions.get(sessionId);
          if (!tracked || tracked.handle.closed) {
            throw new Error(`Embedded signup session ${sessionId || '(missing)'} is closed or unavailable`);
          }
          if (!ref) throw new Error('operate_click requires a non-empty ref');
          const capture = args.capture && typeof args.capture === 'object' && !Array.isArray(args.capture)
            ? args.capture as NonNullable<Parameters<ManagedEmbeddedSignupSession['click']>[1]>['capture']
            : undefined;
          const summary = await tracked.handle.click(ref, capture ? { capture } : undefined);
          return { content: [], structuredContent: { ...summary, session_id: sessionId, observation: summary } };
        }
        if (name === 'operate_extract') {
          const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
          const tracked = this.embeddedSessions.get(sessionId);
          if (!tracked || tracked.handle.closed) {
            throw new Error(`Embedded signup session ${sessionId || '(missing)'} is closed or unavailable`);
          }
          const capture = args.capture && typeof args.capture === 'object' && !Array.isArray(args.capture)
            ? args.capture as NonNullable<Parameters<ManagedEmbeddedSignupSession['extract']>[0]>['capture']
            : undefined;
          const store = args.store && typeof args.store === 'object' && !Array.isArray(args.store)
            ? args.store as NonNullable<Parameters<ManagedEmbeddedSignupSession['extract']>[0]>['store']
            : undefined;
          const extractOptions: Parameters<ManagedEmbeddedSignupSession['extract']>[0] = {
            ...(capture ? { capture } : {}),
            ...(store ? { store } : {})
          };
          const summary = await tracked.handle.extract(
            Object.keys(extractOptions).length ? extractOptions : undefined
          );
          return { content: [], structuredContent: { ...summary, session_id: sessionId, observation: summary } };
        }
        if (name === 'operate_type') {
          const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
          const ref = typeof args.ref === 'string' ? args.ref.trim() : '';
          const tracked = this.embeddedSessions.get(sessionId);
          if (!tracked || tracked.handle.closed) {
            throw new Error(`Embedded signup session ${sessionId || '(missing)'} is closed or unavailable`);
          }
          if (!ref) throw new Error('operate_type requires a non-empty ref');
          const hasText = typeof args.text === 'string';
          const hasSlot = typeof args.slot === 'string' && args.slot.trim().length > 0;
          if (hasText === hasSlot) throw new Error('operate_type requires either text or a non-empty slot');
          const input: SignupTypeInput = hasSlot
            ? { slot: (args.slot as string).trim() }
            : { text: args.text as string };
          const summary = await tracked.handle.type(ref, input);
          return { content: [], structuredContent: { ...summary, session_id: sessionId, observation: summary } };
        }
        if (name === 'operate_navigate') {
          const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
          const url = typeof args.url === 'string' ? args.url.trim() : '';
          const tracked = this.embeddedSessions.get(sessionId);
          if (!tracked || tracked.handle.closed) {
            throw new Error(`Embedded signup session ${sessionId || '(missing)'} is closed or unavailable`);
          }
          if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) {
            throw new Error('operate_navigate requires a valid http or https url');
          }
          const summary = await tracked.handle.navigate(url);
          return { content: [], structuredContent: { ...summary, session_id: sessionId, observation: summary } };
        }
        if (name === 'operate_observe') {
          const sessionId = typeof args.session_id === 'string' ? args.session_id : '';
          const tracked = this.embeddedSessions.get(sessionId);
          if (!tracked || tracked.handle.closed) {
            throw new Error(`Embedded signup session ${sessionId || '(missing)'} is closed or unavailable`);
          }
          const observation = await tracked.handle.observe(args.format === 'full' ? 'full' : 'compact');
          return { content: [], structuredContent: { ...observation, session_id: sessionId, observation } };
        }
        if (name === 'operate_finish') {
          if (typeof args.session_id === 'string') {
            const tracked = this.embeddedSessions.get(args.session_id);
            this.embeddedSessions.delete(args.session_id);
            if (tracked) await tracked.handle.close();
          }
          return { content: [], structuredContent: { ok: true } };
        }
        if (name === 'fetch_credential' || name === 'use_credential') {
          return {
            content: [],
            structuredContent: {
              status: 'refused',
              reason: 'Embedded signup stores captured keys directly in Grunt local vault; Squire cloud vault export is not used.'
            }
          };
        }
        throw new Error(`Unsupported embedded signup operation: ${name}`);
      }
    };
  }
  private serviceSignal(provider: string) {
    let controller = this.services.get(provider);
    if (!controller) { controller = new AbortController(); this.services.set(provider, controller); }
    return AbortSignal.any([this.signal, controller.signal]);
  }
  private async scoped<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort: (() => void) | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        abort = () => reject(new Error('Provider signup cancelled'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      })]);
    } finally { if (abort) signal.removeEventListener('abort', abort); }
  }
  private async serviceCall(provider: string, name: string, args: ObjectValue) {
    this.serviceSignal(provider).throwIfAborted();
    // Cancelling an operation before a first response discards its new session ID.
    // Let that one bounded create/drive finish, then close any late session.
    // Known-session calls can be aborted immediately and cleaned up by ID.
    const initial = name === 'operate_drive' && !args.session_id;
    const serviceSignal = this.serviceSignal(provider);
    return this.callContext.run({
      provider,
      signal: initial ? this.initialDriveSignal : serviceSignal,
      // Waiting work must remain cancellable even when its eventual first call
      // needs to retain a late response containing the owned browser session ID.
      queueSignal: serviceSignal
    }, () => this.call(name, args));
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
    let controller = this.services.get(provider);
    if (!controller) { controller = new AbortController(); this.services.set(provider, controller); }
    controller.abort(new Error('Provider signup cancelled'));
    await this.finishSession(provider);
  }
  connect(): Promise<void> {
    return this.connection ??= this.connectOnce().catch(error => { this.connection = undefined; throw error; });
  }
  private async connectOnce() {
    try {
      const connected = await ensureEmbeddedSignupSession(
        {
          directory: this.directory,
          signal: this.signal,
          noHuman: gruntEnv('SETUP_NO_HUMAN') === '1',
          ...(this.options.background !== undefined ? { background: this.options.background } : {}),
          ...(this.options.onBrokerStart ? { onBrokerStart: this.options.onBrokerStart } : {}),
          ...(this.options.onSignInOpen ? { onSignInOpen: this.options.onSignInOpen } : {}),
          ...(this.options.squireOptions ? { squireOptions: this.options.squireOptions } : {})
        },
        this.options.embeddedRuntime
      );
      this.signupSession = connected.session;
      this.connectionState = connected.state;
      this.metadata = undefined;
    } catch (error) {
      if (isSignupConfigError(error) || error instanceof SetupRefusal || this.signal.aborted) throw error;
      const raw = error instanceof Error ? error.message : String(error);
      if (/needs human verification/i.test(raw)) throw error;
      const reason = connectionReason(redactVaultSecrets(raw));
      const instruction = 'Could not connect Grunt embedded signup session; rerun usegrunt setup';
      throw new Error((reason ? `${instruction}: ${reason}` : instruction).slice(0, 300));
    }
  }
  async call(name: string, args: ObjectValue, connectionCheck = false): Promise<ObjectValue> {
    const callContext = this.callContext.getStore();
    const provider = callContext?.provider
      ?? (typeof args.service === 'string' ? args.service : [...this.sessions].find(([, id]) => id === args.session_id)?.[0]);
    const queueSignal = callContext?.queueSignal ?? (provider ? this.serviceSignal(provider) : this.signal);
    const sessionId = typeof args.session_id === 'string' && args.session_id.trim() ? args.session_id.trim() : undefined;
    const resumingOpenSession = name === 'operate_drive' && sessionId !== undefined && this.hasOpenEmbeddedSession(sessionId);
    let release = (name === 'operate_drive' || name === 'operate_start') && !resumingOpenSession
      ? await this.browserSlot(queueSignal, provider)
      : undefined;
    const takeSlotRelease = release ? () => {
      const owned = release;
      release = undefined;
      return owned;
    } : undefined;
    try {
      // A slot can be granted just before cancellation. Recheck before dispatch.
      if (release || resumingOpenSession) queueSignal.throwIfAborted();
      const result = await this.client.callTool(
        { name, arguments: args },
        undefined,
        {
          timeout: name === 'operate_finish' ? 10000 : 60000,
          ...(name === 'operate_finish' ? {} : { signal: callContext?.signal ?? queueSignal }),
          ...(provider ? { provider } : {}),
          ...(takeSlotRelease ? { takeSlotRelease } : {})
        }
      ).catch(error => {
        if (connectionCheck || isSignupConfigError(error) || error instanceof SetupRefusal) throw error;
        throw new Error(`Squire ${name} is unavailable; resume setup after reconnecting Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
      });
      if (result.isError) {
        const reason = connectionCheck ? (result.content as { type: string; text?: string }[])
          .filter(part => part.type === 'text').map(part => part.text ?? '').join(' ') : '';
        throw new Error(reason || `Squire ${name} failed; inspect Squire for the required action. Run: ${SQUIRE_CONNECT_COMMAND}`);
      }
      if (result.structuredContent) return object(result.structuredContent);
      for (const part of result.content as { type: string; text?: string }[]) {
        if (part.type === 'text' && part.text) { try { return object(JSON.parse(part.text)); } catch { /* Do not echo upstream output. */ } }
      }
      throw new Error(`Squire ${name} returned an unsupported result`);
    } finally {
      release?.();
    }
  }
  credentials = {
    list: async (): Promise<Credential[]> => {
      const list = await (this.metadata ??= this.call('list_credentials', { fields: 'summary' }).then(result => {
        if (!Array.isArray(result.credentials)) throw new Error('Squire did not return vault metadata');
        const entries = result.credentials as Credential[];
        this.recordCredentialBaseline(entries);
        return entries;
      }).catch(error => { this.metadata = undefined; throw error; }));
      return structuredClone(list);
    },
    grant: async (reference: string) => {
      let grant = this.grants.get(reference);
      if (!grant) { grant = this.grant(reference).catch(error => { this.grants.delete(reference); throw error; }); this.grants.set(reference, grant); }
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
        throw new Error(`Squire passkey approval required to export ${provider} key. Run: usegrunt vault export ${provider}`);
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
    if (!options.stage) await writeVaultEntry(provider, { api_key: secret, origin, source: 'squire' }, options.directory ?? configRoot());
    return { base_url: origin, token: secret };
  }

  private async finishSession(provider: string, completed = false) {
    const id = this.sessions.get(provider);
    if (!id) return;
    const existing = this.finishing.get(id);
    if (existing) return existing;
    const pending = (async () => {
      try {
        await this.call('operate_finish', { session_id: id, outcome: completed ? 'result' : 'none',
          ...(completed ? { summary: 'grunt provider key stored in user vault' } : {}) });
        if (this.sessions.get(provider) === id) this.sessions.delete(provider);
        this.recoveryChoices.delete(provider);
        this.signupWithoutOperator.delete(provider);
        this.signupFacts.delete(provider);
        this.retries.delete(provider);
        this.preExistingRefs.delete(provider);
        this.preExistingRefsBaselined.delete(provider);
        this.preExistingVaultFingerprint.delete(provider);
        this.deadKeyLabels.delete(provider);
      } catch { /* Preserve the original error; close retries a failed cleanup. */ }
    })();
    this.finishing.set(id, pending);
    try { await pending; }
    finally { this.finishing.delete(id); }
  }
  async signup(service: string, url: string, goal: string, facts?: Record<string, string>): Promise<void> {
    const deadline = Date.now() + 600000;
    if (facts) this.signupFacts.set(service, facts);
    try {
      while (Date.now() < deadline) {
        this.serviceSignal(service).throwIfAborted();
        const result = await this.drive(service, url, goal);
        if (result.run.state === 'completed') return;
        if (result.run.state !== 'running') throw new SetupFailure(this.failures.get(service) ?? result.reason ?? 'browser could not continue');
      }
      await this.runs.timeout(service, url);
      throw new Error(`${service}: signup timed out; rerun setup to resume. Run: usegrunt add ${service}`);
    } finally { this.signupFacts.delete(service); await this.finishSession(service); }
  }
  async captureGeminiKey(url: string, goal: string) {
    const provider = 'gemini';
    if (this.stageGeminiCapture) throw new SetupFailure('gemini: signup is already in progress');
    this.stageGeminiCapture = true;
    this.capturedInMemory.delete(provider);
    try {
      await this.signup(provider, url, goal);
      const grant = this.capturedInMemory.get(provider);
      if (!grant) throw new SetupFailure(`${provider}: signup completed without capturing a key`);
      return grant;
    } finally {
      this.capturedInMemory.delete(provider);
      this.stageGeminiCapture = false;
    }
  }
  private async drive(provider: string, url?: string, goal?: string): Promise<Run> {
    if (this.closed) throw new Error('Squire setup is closed');
    const currentRegistry = this.options.registry?.() ?? bundledRegistry;
    const resolvedUrl = url ?? registryEntry(currentRegistry, provider, undefined)?.signup ?? PROVIDERS[provider];
    const id = registryEntry(currentRegistry, provider, resolvedUrl)?.id ?? provider;
    if (isRegistryRetired(currentRegistry, id)) throw new Error(`${id}: free offer is retired`);
    await assertProviderNotRefused(this.options.directory ?? configRoot(), id);
    this.failures.delete(provider);
    this.failureDetails.delete(provider);
    let started = false;
    const pending = this.driveOnce(provider, resolvedUrl, goal, () => { started = true; }).catch(async error => {
      await this.finishSession(provider); throw error;
    });
    this.pending.add(pending);
    void pending.then(() => this.pending.delete(pending), () => this.pending.delete(pending));
    let result: Run | undefined;
    try { return result = await this.scoped(pending, this.serviceSignal(provider)); }
    catch (error) { await this.finishSession(provider); throw error; }
    finally {
      if (started && !this.serviceSignal(provider).aborted && result?.run.state !== 'running') {
        this.options.signedUp?.(id, result?.run.state === 'completed');
      }
    }
  }
  private async driveOnce(provider: string, url: string | undefined, goal: string | undefined, started: () => void): Promise<Run> {
    const currentRegistry = this.options.registry?.() ?? bundledRegistry;
    const entry = registryEntry(resolveRegistryMigrations(currentRegistry), provider, url);
    const compatible = isDeclarativeAdapter(entry) ? entry.declarative.compatibleApi : undefined;
    const hinted = entry?.hints;
    const store = squireStore(provider, currentRegistry);
    const capture = store && compatible?.setup
      ? ` Capture the API key with api_hosts [${store.api_hosts.map(host => JSON.stringify(host)).join(', ')}]${store.api_hosts.length > 1 ? ' in that order' : ''} and auth_shape "bearer", service ${provider}, label ${store.label}. ${isDeclarativeAdapter(entry) ? entry.declarative.setupInstructions ?? '' : ''}`
      : '';
    const termsInstruction = ` ${SIGNUP_CONSENTS}${FREE_PLAN_ONLY}`;
    const normalizedVaultProvider = vaultProviderForService(provider) ?? provider;
    const replacingDeadKey = await hasDeadKey(this.directory, provider)
      || (normalizedVaultProvider !== provider && await hasDeadKey(this.directory, normalizedVaultProvider));
    const compose = (hints: string) => {
    const customGoal = goal === undefined ? undefined : `${goal}${hints}`;
    const keyInstruction = replacingDeadKey
      ? 'The previously saved API key was rejected. Do not recapture the rejected key; create a new free API key for grunt (or rotate only the exact rejected grunt key if its full key name matches and the site only allows one key) without touching any other key, creating a second account, or touching billing.'
      : 'Capture an existing working API key when the site can show its value; create one API key for grunt only when none can be captured.';
    const kiloInstruction = provider === 'kilo'
      ? (replacingDeadKey
        ? ' The previously saved Kilo API key was rejected (HTTP 401). Do not recapture the rejected key; create a new free API key for grunt (or rotate only the exact rejected grunt key if its full key name matches and Kilo only allows one key) without touching any other key, creating a second account, or touching billing. Capture the newly issued key with api_hosts ["api.kilo.ai", "ai-gateway.kilo.ai"] in that order and auth_shape "bearer"; grunt uses /api/gateway beneath the grant.'
        : ' Reuse the existing profile API key without resetting it. Capture with api_hosts ["api.kilo.ai", "ai-gateway.kilo.ai"] in that order and auth_shape "bearer"; grunt uses /api/gateway beneath the grant.')
      : '';
    return (customGoal ?? `Use the user's existing ${provider} account or sign up for one. ${compatible?.setup?.oauth === 'github' ? 'Use GitHub OAuth for the free path; do not use Google OAuth because that path requires billing.' : "Prefer Google OAuth using the user's Squire-connected identity."} ${keyInstruction} Store it in this user's Squire vault with service ${provider}. Use operate_extract to capture the key directly into the vault; never put its value in your answer.${kiloInstruction}${provider === 'nvidia' ? ' Capture the API key with api_hosts ["integrate.api.nvidia.com"] and auth_shape "bearer". Never reset or rotate an existing key.' : ''}${capture}${hints} No paid plan or payment method. Use Squire's configured verification tools, including its configured CAPTCHA solver when needed. Stop on provider refusal.`) + termsInstruction;
    };
    const includeHints = Boolean(hinted) && !(goal !== undefined && goal.includes(hinted!));
    const withHints = includeHints ? compose(`${PROVIDER_HINTS}${hinted}`) : undefined;
    // Hints are optional; drop them rather than exceed the drive's goal limit.
    const instruction = withHints !== undefined && withHints.length <= DRIVE_GOAL_LIMIT ? withHints : compose('');
    const signal = this.serviceSignal(provider);
    const stopOnAccountRefusal = async (result: ObjectValue) => {
      if (!showsAccountRefusal(result)) return;
      const error = new Error('provider account banned');
      throw await recordProviderRefusal(this.options.directory ?? configRoot(), entry?.id ?? provider, error);
    };
    // The last Squire result, so a drop can report Squire's own stop reason.
    let last: ObjectValue | undefined;
    const dropped = async (stop: string): Promise<Run> => {
      const words = setupReason(stop === 'provider refused' ? last?.reason : undefined, pageWords(last));
      const diagnostic: SquireDiagnostic = {
        ...(typeof last?.question === 'string' ? { question: redactedText(last.question) } : {}),
        ...(typeof last?.confidence === 'number' ? { confidence: last.confidence } : {}),
        ...(typeof last?.reason === 'string' && stop !== 'provider refused' ? { reason: setupReason(last.reason) } : {})
      };
      const reason = [stop, words && `the page says: ${words}`].filter(Boolean).join('; ');
      const own = squireWords(diagnostic);
      this.failures.set(provider, [reason, own].filter(Boolean).join('; '));
      if (last) {
        const needs = object(last.needs_user);
        const detail = setupReason(...[['status', last.status], ['reason', last.reason], ['remaining', last.remaining], ['field', last.field],
          ['needs', needs.wall], ['message', needs.message], ['error', last.error]]
          .filter(([, value]) => typeof value === 'string' && value.trim()).map(([name, value]) => `${name}: ${value};`));
        if (detail) this.failureDetails.set(provider, detail);
      }
      await this.finishSession(provider);
      return { run: { id: provider, state: 'dropped' }, decision: 'drop', reason, diagnostic };
    };
    const checkCaptured = !goal && !compatible?.setup;
    const expectsKeyCapture = (!goal || /\b(?:operate_extract|capture\b.*\bkey|api[_ ]?key)\b/i.test(goal))
      && !['freepi', 'nous', 'livekit', 'mistral-vibe', 'perch'].includes(provider);
    if (!this.sessions.has(provider)) {
      this.capturedInMemory.delete(normalizedVaultProvider);
      this.capturedInMemory.delete(provider);
      this.capturedThisSession.delete(normalizedVaultProvider);
      this.capturedThisSession.delete(provider);
      if (this.hasListedCredentials) {
        this.preExistingRefs.set(provider, new Set(this.knownRefs));
        this.preExistingRefsBaselined.add(provider);
      } else {
        this.preExistingRefs.set(provider, new Set());
        this.preExistingRefsBaselined.delete(provider);
      }
      this.preExistingVaultFingerprint.delete(provider);
      this.deadKeyLabels.delete(provider);
      if (isVaultProvider(normalizedVaultProvider)) {
        const beforeLocal = await readVaultGrant(normalizedVaultProvider, this.directory).catch(() => undefined);
        if (beforeLocal) this.preExistingVaultFingerprint.set(provider, credentialFingerprint(beforeLocal));
      }
      if (expectsKeyCapture && replacingDeadKey) {
        this.metadata = undefined;
        try {
          const before = await this.credentials.list();
          const existing = this.preExistingRefs.get(provider) ?? new Set<string>();
          const matchedDeadLabels = new Set<string>();
          for (const item of before) {
            if (item.reference) existing.add(item.reference);
            if (sameService(item, provider) && item.label && !/^default$/i.test(item.label.trim())
              && await isDeadReference(this.directory, provider, item.reference)) {
              matchedDeadLabels.add(item.label.trim());
            }
          }
          if (matchedDeadLabels.size) this.deadKeyLabels.set(provider, [...matchedDeadLabels]);
          this.preExistingRefs.set(provider, existing);
          this.preExistingRefsBaselined.add(provider);
        } catch {
          // Without a remote baseline, completion requires capture evidence tied to this session.
        }
      }
    }
    const hasCaptureEvidence = async (res?: ObjectValue) => {
      if (res && (res.captured === true || Boolean(res.stored_credential))) return true;
      if (this.capturedThisSession.has(normalizedVaultProvider) || this.capturedThisSession.has(provider)) return true;
      const inMemory = this.capturedInMemory.get(normalizedVaultProvider) ?? this.capturedInMemory.get(provider);
      if (inMemory) {
        const prevFp = this.preExistingVaultFingerprint.get(provider);
        if ((!prevFp || credentialFingerprint(inMemory) !== prevFp) && !(await isDeadGrant(this.directory, provider, inMemory))) {
          return true;
        }
      }
      const prevLocalFp = this.preExistingVaultFingerprint.get(provider);
      if (isVaultProvider(normalizedVaultProvider)) {
        const afterLocal = await readVaultGrant(normalizedVaultProvider, this.directory).catch(() => undefined);
        if (afterLocal && (!prevLocalFp || credentialFingerprint(afterLocal) !== prevLocalFp) && !(await isDeadGrant(this.directory, provider, afterLocal))) {
          return true;
        }
      }
      if (!this.preExistingRefsBaselined.has(provider)) return false;
      const existing = this.preExistingRefs.get(provider);
      this.metadata = undefined;
      const list = await this.credentials.list().catch(() => []);
      for (const credential of list) {
        if (!sameService(credential, provider) || credential.auth_strategy === 'username_password' || !apiKeyField(credential, provider)) continue;
        if (isLocalVaultReference(credential.reference)) {
          if (!isVaultProvider(normalizedVaultProvider)) continue;
          const afterLocal = await readVaultGrant(normalizedVaultProvider, this.directory).catch(() => undefined);
          if (!afterLocal) continue;
          if (prevLocalFp && credentialFingerprint(afterLocal) === prevLocalFp) continue;
          if (await isDeadGrant(this.directory, provider, afterLocal)) continue;
          return true;
        }
        if (existing?.has(credential.reference)) continue;
        if (await isDeadReference(this.directory, provider, credential.reference)) continue;
        return true;
      }
      return false;
    };
    const lastStepReached = (res: ObjectValue) => {
      const obs = object(res.observation);
      const rawUrl = typeof obs.url === 'string' ? obs.url : typeof res.url === 'string' ? res.url : undefined;
      let location: string | undefined;
      if (rawUrl && URL.canParse(rawUrl)) {
        const parsed = new URL(rawUrl);
        location = `${parsed.hostname}${parsed.pathname}`;
      }
      const stage = typeof obs.stage === 'string' && obs.stage.trim() ? obs.stage.trim() : undefined;
      const done = typeof res.done === 'string' && res.done.trim() ? setupReason(res.done) : undefined;
      return [location, stage, done].filter(Boolean).join(' / ').slice(0, 180);
    };
    let answer: string | undefined;
    let waits = 0;
    // key_name answers key-name fields; a provider's own signup facts may name a different key.
    // project_name repeats that key name so a single name field gets the same value either way.
    const facts: Record<string, string> = { key_name: 'grunt', ...this.signupFacts.get(provider), plan: 'free', project_name: this.signupFacts.get(provider)?.key_name ?? 'grunt' };
    while (true) {
      this.serviceSignal(provider).throwIfAborted();
      const session = this.sessions.get(provider);
      started();
      const result = await this.serviceCall(provider, 'operate_drive', {
        ...(session ? { session_id: session } : { url }), goal: instruction,
        facts, max_seconds: 45, max_steps: 60,
        ...(store ? { store } : {}),
        ...(answer ? { answer } : {})
      });
      if (typeof result.session_id === 'string') this.sessions.set(provider, result.session_id);
      last = result;
      signal.throwIfAborted();
      await stopOnAccountRefusal(result);
      answer = undefined;
      // The driver's remaining field can repeat our own goal, including refusal
      // and human-verification instructions. That is not evidence from the site.
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
      const remaining = typeof result.remaining === 'string' && result.remaining.trim()
        && !normalize(instruction).includes(normalize(result.remaining))
        && !normalize(result.remaining).includes(normalize(instruction)) ? result.remaining : undefined;
      const classification = [result.reason, remaining].filter(value => typeof value === 'string').join(' ').replace(/[_-]/g, ' ');
      const observedField = typeof result.field === 'string' && result.field.trim()
        && !normalize(instruction).includes(normalize(result.field))
        && !normalize(result.field).includes(normalize(instruction)) ? result.field : undefined;
      const refusal = ['refused', 'rejected', 'denied', 'forbidden'].includes(String(result.status)) || /\b(?:refus(?:al|ed|es|ing)?|denied|prohibit(?:ed|s)?|not allowed|not permitted|forbidden|disallowed)\b/i.test(`${classification} ${observedField ?? ''}`);
      if (refusal) return dropped('provider refused');
      if (['pending_approval', 'approval_expired', 'card_incomplete'].includes(String(result.status))) return dropped('browser requested an approval');
      if (result.status === 'complete') {
        this.metadata = undefined; // A browser capture may have added a credential.
        if (expectsKeyCapture && !(await hasCaptureEvidence(result))) {
          const step = lastStepReached(result);
          return dropped(`signup completed without capturing a key${step ? ` (last step: ${step})` : ''}`);
        }
        await this.finishSession(provider, true);
        this.serviceSignal(provider).throwIfAborted();
        return { run: { id: provider, state: 'completed' }, decision: 'silent' };
      }
      const active = this.sessions.get(provider);
      const withoutOperator = this.signupWithoutOperator.has(provider);
      const agent = withoutOperator ? undefined : this.options.agent;
      const recoverSignIn = this.batchSignup || withoutOperator;
      // Squire's CAPTCHA auto-solve runs on page observations, never inside a
      // drive turn. Without an operator (which observes the page itself),
      // observe once after each unfinished turn so a gated submit (an
      // invisible Turnstile, for example) can receive its token.
      const fresh = active && !agent
        ? await this.serviceCall(provider, 'operate_observe', { session_id: active }).catch(() => undefined)
        : undefined;
      signal.throwIfAborted();
      const prior = object(result.observation);
      const observed = fresh && (typeof fresh.url === 'string' || Array.isArray(fresh.safe_table)) ? fresh : prior;
      if (observed !== prior) {
        last = { ...result, observation: observed };
        await stopOnAccountRefusal(last);
      }
      // A decision offered by the driver belongs to the page it saw. OAuth
      // redirects and consent dialogs can change that page before we recover.
      const priorUrl = prior.url ?? result.url;
      const observedUrl = observed.url ?? priorUrl;
      const options = priorUrl === observedUrl ? object(result.options) : {};
      const offeredConsent = Object.entries(options).find(([key, label]) => typeof label === 'string' && acceptsSignupConsent(label) && guardedSignupChoice(key, label));
      const usedChoices = this.recoveryChoices.get(provider) ?? new Set<string>();
      this.recoveryChoices.set(provider, usedChoices);
      const controls = observed.safe_table;
      const consentControl = !agent && active && Array.isArray(controls) && controls.find(row => {
        if (!Array.isArray(row) || typeof row[0] !== 'string' || usedChoices.has(row[0])) return false;
        const [label, ...facts] = String(row[2]).split('|');
        const state = facts.find(fact => fact.startsWith('s='))?.slice(2) ?? '';
        return !state.includes('d') && (row[1] === 'b' || (row[1] === 'c' || row[1] === 'switch') && state.includes('u'))
          && acceptsSignupConsent(label!.replace(/^@/, '').replace(/[_-]/g, ' '))
          && guardedSignupChoice(row[0], String(row[2]).replace(/[_|-]/g, ' '));
      });
      if (Array.isArray(consentControl)) {
        usedChoices.add(consentControl[0]);
        await this.serviceCall(provider, 'operate_click', { session_id: active, ref: consentControl[0] });
        continue;
      }
      // Squire keeps polling an inbox this session may not read and reports only
      // that its budget ended while waiting for verification mail. Without inbox
      // consent that wait never ends, so stop now instead of re-driving it.
      if (result.status === 'budget' && /waiting for verification (?:mail|email)/i.test(String(result.reason))
        && this.signupSession?.consentOperatorInboxOtp === false) return dropped('verification email needs inbox consent');
      if (['budget', 'evaluate_timeout'].includes(String(result.status))) return { run: { id: provider, state: 'running' }, decision: 'silent' };
      if (checkCaptured) {
        // A newly captured vault entry can be tested directly unless the goal also
        // requires independent proof of the account's free-plan settings.
        // Pre-existing (or dead) vault entries must never short-circuit signup.
        if (await hasCaptureEvidence(result)) {
          await this.finishSession(provider, true);
          return { run: { id: provider, state: 'completed' }, decision: 'silent' };
        }
      }
      const retry = oauthRetry(result);
      if (!active) return dropped('browser could not continue');
      const turns = this.retries.get(provider) ?? 0;
      if (turns >= 8) return dropped('browser recovery limit reached');
      this.retries.set(provider, turns + 1);
      if (retry) { await delay(3000, undefined, { signal }); answer = 'WAIT'; continue; }
      // Recovery requires an observed key-name field, even when a fact is offered.
      const keyName = this.signupFacts.get(provider)?.key_name;
      const pageUrl = observedUrl;
      if (keyName && result.status === 'needs_value' && typeof result.field === 'string' && keyNameField(result.field, pageUrl)) {
        const fieldName = result.field.trim();
        if (!usedChoices.has(`field:${fieldName}`)) {
          usedChoices.add(`field:${fieldName}`);
          facts[fieldName] = keyName;
          this.signupFacts.set(provider, { ...this.signupFacts.get(provider), [fieldName]: keyName });
          answer = Object.hasOwn(options, 'key_name') ? 'key_name' : keyName;
          continue;
        }
      }
      const fieldLabel = (row: unknown[]) => String(row[2]).split('|')[0]!.replace(/^@/, '').trim();
      const nameRow = keyName && result.status === 'low_confidence' && Array.isArray(observed.safe_table)
        ? observed.safe_table.find((row): row is unknown[] => Array.isArray(row) && row[1] === 't'
          && keyNameField(fieldLabel(row), observed.url) && !usedChoices.has(`field:${fieldLabel(row)}`)) : undefined;
      if (nameRow && Object.hasOwn(options, 'key_name') && !usedChoices.has('fact:key_name')) {
        usedChoices.add('fact:key_name');
        answer = 'key_name';
        continue;
      }
      const nameTarget = nameRow && Object.entries(options).find(([, label]) => typeof label === 'string'
        && label.trim().toLowerCase() === fieldLabel(nameRow).toLowerCase());
      if (keyName && nameRow && nameTarget) {
        usedChoices.add(`field:${fieldLabel(nameRow)}`);
        // Squire matches a fact to a field by the field's own label.
        facts[fieldLabel(nameRow)] = keyName;
        this.signupFacts.set(provider, { ...this.signupFacts.get(provider), [fieldLabel(nameRow)]: keyName });
        answer = nameTarget[0];
        continue;
      }
      if (keyName && result.status === 'low_confidence' && !Array.isArray(observed.safe_table)) {
        if (typeof result.field === 'string' && keyNameField(result.field, pageUrl)
          && Object.hasOwn(options, 'key_name') && !usedChoices.has('fact:key_name')) {
          const fieldName = result.field.trim();
          usedChoices.add('fact:key_name');
          facts[fieldName] = keyName;
          this.signupFacts.set(provider, { ...this.signupFacts.get(provider), [fieldName]: keyName });
          answer = 'key_name';
          continue;
        }
        const embeddedNameTarget = Object.entries(options).find(([, label]) => typeof label === 'string'
          && keyNameField(label, pageUrl) && !usedChoices.has(`field:${label.trim()}`));
        if (embeddedNameTarget) {
          const fieldName = String(embeddedNameTarget[1]).trim();
          usedChoices.add(`field:${fieldName}`);
          facts[fieldName] = keyName;
          this.signupFacts.set(provider, { ...this.signupFacts.get(provider), [fieldName]: keyName });
          answer = embeddedNameTarget[0];
          continue;
        }
      }
      // An unsure drive often waits on an empty email field it was given a value
      // for. When it offers that field, fill the supplied email once.
      // Squire types a fact only into a field its key names, and a device code's
      // field is named by the page ('Code shown in your terminal'). Offer the
      // supplied code under that field's own label once.
      const userCode = this.signupFacts.get(provider)?.user_code;
      const codeRow = userCode && result.status === 'low_confidence' && Array.isArray(observed.safe_table)
        ? observed.safe_table.find((row): row is unknown[] => Array.isArray(row) && row[1] === 't'
          && /\bcode\b/i.test(fieldLabel(row).replace(/[-_]/g, ' ')) && !usedChoices.has(`field:${fieldLabel(row)}`)) : undefined;
      if (userCode && codeRow) {
        const label = fieldLabel(codeRow);
        usedChoices.add(`field:${label}`);
        facts[label] = userCode;
        this.signupFacts.set(provider, { ...this.signupFacts.get(provider), [label]: userCode });
        continue;
      }
      const suppliedEmail = this.signupFacts.get(provider)?.email;
      const emailTarget = suppliedEmail && result.status === 'low_confidence' && !usedChoices.has('fact:email')
        && Object.entries(options).find(([key, label]) => /^k/.test(key) && typeof label === 'string'
          && /^e-?mail(?: address)?\b/i.test(label.trim()));
      if (emailTarget) {
        usedChoices.add('fact:email');
        answer = emailTarget[0];
        continue;
      }
      // Background signups use the router's driver too; it cannot hand off to a person.
      if (agent && url) {
        let agentResult = result;
        try {
          // Only permit rotation for labels tied directly to the rejected credential;
          // never fall back to signup key_name or store label guesses.
          const replacementKeyNames = this.deadKeyLabels.get(provider) ?? [];
          agentResult = await this.harnessSignup(provider, url, instruction, result, active, signal, {
            allowKeyReplacement: replacingDeadKey,
            replacementKeyNames
          });
        } catch (error) {
          signal.throwIfAborted();
          const failure = setupFailureReason(error);
          // Timeout leaves the operator in place. An unavailable operator has
          // already exhausted its candidates before reaching this catch.
          if (signupOperatorUnavailable(failure)) {
            if (!this.options.background && !this.batchSignup) return dropped(failure);
            // Let Squire inspect the current page in the same session.
            this.signupWithoutOperator.add(provider);
            console.error(`grunt routes: ${provider} continuing signup with Squire (operator: ${failure})`);
            continue;
          }
        }
        last = agentResult;
        await stopOnAccountRefusal(agentResult);
        if (['refused', 'rejected', 'denied', 'forbidden'].includes(String(agentResult.status))) return dropped('provider refused');
        if (agentResult.status === 'complete') {
          this.metadata = undefined;
          if (expectsKeyCapture && !(await hasCaptureEvidence(agentResult))) {
            const step = lastStepReached(agentResult);
            return dropped(`signup completed without capturing a key${step ? ` (last step: ${step})` : ''}`);
          }
          await this.finishSession(provider, true);
          return { run: { id: provider, state: 'completed' }, decision: 'silent' };
        }
        // Reported if no recovery below succeeds.
        if (agentResult.status === 'needs_human') this.failures.set(provider, 'needs human verification');
        // The operator may yield or time out after useful browser work. Its calls
        // are drained above; let the drive inspect that page before giving up.
        else continue;
      }
      const used = this.recoveryChoices.get(provider) ?? new Set<string>();
      this.recoveryChoices.set(provider, used);
      if (!agent && offeredConsent && !used.has(String(offeredConsent[1]))) {
        used.add(String(offeredConsent[1]));
        answer = offeredConsent[0];
        continue;
      }
      const recoverOAuth = !agent && (recoverSignIn || this.options.background);
      const oauthProvider = compatible?.setup?.oauth === 'github' || /use GitHub OAuth/i.test(instruction) ? 'GitHub' : 'Google';
      const oauth = recoverOAuth && Object.entries(options).find(([, label]) => typeof label === 'string'
        && new RegExp(`^(?:sign in|sign up|continue|log in|login) with ${oauthProvider}$`, 'i').test(label.trim())
        && !used.has(label.trim().toLowerCase()));
      if (oauth) {
        used.add(String(oauth[1]).trim().toLowerCase());
        used.add(oauthProvider);
        answer = oauth[0];
        continue;
      }
      if (recoverOAuth && url && !used.has(oauthProvider)) {
        const current = typeof observed.url === 'string' && URL.canParse(observed.url) ? new URL(observed.url) : undefined;
        const controls = Array.isArray(observed.safe_table) ? observed.safe_table : [];
        const alias = new RegExp(`^@(?:sign-in|sign-up|log-in|login|continue)-with-${oauthProvider}(?:-${oauthProvider})?$`, 'i');
        const login = current && new URL(current).origin === new URL(url).origin && controls.find(row =>
          Array.isArray(row) && typeof row[0] === 'string' && ['b', 'l'].includes(row[1])
          && (alias.test(String(row[2]).split('|')[0]!)
            || String(row[2]).toLowerCase().startsWith(`@${oauthProvider.toLowerCase()}|`)
              && String(row[2]).split('|').includes('a=login')));
        if (login) {
          const clicked = await this.serviceCall(provider, 'operate_click', { session_id: active, ref: login[0] });
          if (oauthRetry(clicked)) { await delay(3000, undefined, { signal }); answer = 'WAIT'; }
          else used.add(oauthProvider);
          continue;
        }
      }
      if (!agent && result.status === 'low_confidence' && !Object.keys(object(result.needs_user)).length) {
        const question = JSON.stringify([observedUrl, Object.keys(options).sort()]);
        const choiceKey = (key: string) => `answer:${question}:${key}`;
        const choices = Object.fromEntries(Object.entries(options).filter(([key]) => !used.has(choiceKey(key))));
        const selected = await recoverSignupAnswer({
          directory: this.directory, provider, pageUrl: observedUrl, hints: hinted, choices, probabilities: result.probabilities, signal
        }).catch(() => undefined);
        signal.throwIfAborted();
        if (selected) {
          used.add(choiceKey(selected));
          answer = selected;
          continue;
        }
      }
      if (recoverSignIn && !agent && waits < 2 && /(?:confidence|loading|no progress)/i.test(`${classification} ${result.status}`.replace(/_/g, ' '))) {
        waits++;
        answer = 'WAIT';
        continue;
      }
      // Setup never hands a browser to the person. In the background the caller
      // drives the same session again; in the foreground this provider is dropped.
      if (this.options.background) return { run: { id: provider, state: 'running' }, decision: 'silent' };
      return dropped(this.failures.get(provider) ?? 'browser could not continue');
    }
  }
  private async harnessSignup(
    provider: string,
    url: string,
    goal: string,
    initial: ObjectValue,
    session: string,
    signal: AbortSignal,
    options: { allowKeyReplacement?: boolean; replacementKeyNames?: readonly string[] } = {}
  ) {
    const choiceOptions = options.allowKeyReplacement
      ? { allowKeyReplacement: true, ...(options.replacementKeyNames?.length ? { replacementKeyNames: options.replacementKeyNames } : {}) }
      : {};
    const tools = await this.client.listTools();
    let latest = initial;
    let started = false;
    // Calls run one at a time on the shared page state; a parallel call waits its turn.
    let queue = Promise.resolve();
    let observation = object(initial.observation);
    // A password the free model invents would sit in its provider's logs and never reach the vault.
    const password = /\bpass(?:word|code)\b/i;
    // A provider refusal the operator meets mid-run (an observed error redirect)
    // ends the run, and the drive records it once the operator returns.
    let refused: ObjectValue | undefined;
    const seen = (result: ObjectValue) => { if (!refused && showsAccountRefusal(result)) refused = result; return result; };
    const terminal = () => refused !== undefined || ['complete', 'refused', 'rejected', 'denied', 'forbidden'].includes(String(latest.status));
    // After a terminal result, answer every further call with a final stop instead
    // of replaying the stale page, which reads as unfinished work.
    const finished = () => refused ? { status: 'refused', reason: 'The provider refused this account. No further browser steps are available; stop calling tools and report the refusal.' }
      : latest.status === 'complete'
      ? { status: 'complete', reason: 'Squire finished this signup and stored any requested key in the vault. No further browser steps are needed; stop calling tools and report that Squire completed.' }
      : { status: String(latest.status), reason: 'This signup has stopped. No further browser steps are available; stop calling tools and report the status.' };
    try { await this.options.agent!({
      service: provider, url, goal, signal,
      tools: tools.tools.filter(tool => signupAgentTools.has(tool.name)),
      call: async (name, args) => {
        const turn = queue;
        let done!: () => void;
        queue = new Promise<void>(resolve => { done = resolve; });
        await turn;
        try {
          if (terminal()) return finished();
          if (!signupAgentTools.has(name)) return { status: 'stopped', reason: 'Tool unavailable for this signup' };
          signal.throwIfAborted();
          if (!started) {
            if (name !== 'operate_drive') return { status: 'stopped', reason: 'Call operate_drive first' };
            started = true;
            return signupAgentResult(latest);
          }
          if (name === 'operate_drive') {
            const answer = typeof args.answer === 'string' ? args.answer : undefined;
            // Squire's fixed resume answers move no control. Any other answer may name an
            // offered key or a current page control, so its label must pass the payment and key check.
            const fixed = answer !== undefined && (['WAIT', 'wait', 'DONE', 'done'].includes(answer)
              || ['BLOCKED', 'NONE_OF_THESE', 'STUCK', 'TAKE_OVER', 'I AM TAKING OVER'].includes(answer.trim().toUpperCase()));
            const observed = () => (Array.isArray(observation.safe_table) ? observation.safe_table : [])
              .find(row => Array.isArray(row) && (row[0] === answer || row[2] === answer));
            if (answer !== undefined && !fixed && !Object.hasOwn(object(latest.options), answer) && !observed())
              observation = seen(await this.serviceCall(provider, 'operate_observe', { session_id: session }));
            if (refused) return finished();
            const control = observed();
            const answerLabel = answer !== undefined && Object.hasOwn(object(latest.options), answer) ? object(latest.options)[answer] : Array.isArray(control) ? control[2] : undefined;
            if (answer !== undefined && !fixed && !guardedSignupChoice(answer, answerLabel, choiceOptions))
              return { status: 'invalid_answer', reason: 'Choose a safe, currently offered option or WAIT',
                allowed_answers: [...Object.entries(object(latest.options)).filter(([key, label]) => guardedSignupChoice(key, label, choiceOptions)).map(([key]) => key), 'WAIT'] };
            if (oauthRetry(latest)) await delay(3000, undefined, { signal });
            // Forward the operator's facts (e.g. "Key Name": "grunt"); Grunt's own facts win.
            const facts = Object.fromEntries(Object.entries(object(args.facts)).filter(([key, value]) => typeof value === 'string' && !password.test(key)));
            latest = seen(await this.serviceCall(provider, name, { session_id: session, goal, facts: { ...facts, ...this.signupFacts.get(provider), plan: 'free', project_name: this.signupFacts.get(provider)?.key_name ?? 'grunt' }, max_seconds: 45, max_steps: 30,
              ...(answer ? { answer } : {}) }));
            if (refused) return finished();
            observation = object(latest.observation);
            return signupAgentResult(latest);
          }
          if (name === 'operate_extract') {
            const capture = signupCapture(args.capture, provider);
            const store = args.store === undefined ? undefined : object(args.store);
            if (args.into_slot !== undefined || capture === null || (store && store.service !== provider) || (!store && !capture))
              return { status: 'stopped', reason: 'Capture directly into this provider’s vault entry' };
            args = { ...(typeof args.selector === 'string' ? { selector: args.selector } : {}), ...(store ? { store } : {}), ...(capture ? { capture } : {}) };
          }
          // OAuth only: the sealed password actions stay with operate_drive.
          if (name === 'operate_login') args = { action: 'oauth', provider: args.provider, ref: args.ref };
          // A local file page would hand its contents to the free model.
          if (name === 'operate_navigate' && !/^https?:\/\//i.test(String(args.url))) return { status: 'stopped', reason: 'Navigate to an http or https page' };
          const text = typeof args.text === 'string' ? args.text : '';
          if (['operate_click', 'operate_type', 'operate_select'].includes(name)) {
            const ref = typeof args.ref === 'string' ? args.ref : args.target;
            const find = () => (Array.isArray(observation.safe_table) ? observation.safe_table : [])
              .find(row => Array.isArray(row) && row[0] === ref);
            // A ref the cached page lacks is looked up on a fresh observation.
            if (!find()) observation = seen(await this.serviceCall(provider, 'operate_observe', { session_id: session }));
            if (refused) return finished();
            const control = find();
            const label = Array.isArray(control) ? String(control[2] ?? '') : '';
            const safe = name === 'operate_type' ? Array.isArray(control) && !password.test(`${String(ref)} ${label}`.replace(/[_|-]/g, ' ')) : guardedSignupChoice(String(ref), label, choiceOptions);
            if (!safe) return { status: 'stopped', reason: name === 'operate_type' && control ? 'Type into a field other than a password; operate_drive fills passwords' : 'Observe and choose a safe browser control: use a ref from the latest operate_observe result' };
            if (name === 'operate_click') {
              const capture = signupCapture(args.capture, provider, { allowClipboard: true, allowWriteId: false });
              if (capture === null) return { status: 'stopped', reason: 'Capture directly into this provider’s vault entry' };
              args = { ref, ...(capture ? { capture } : {}) };
            }
            if (name === 'operate_type') args = { ref, text };
            if (name === 'operate_select') {
              const values = Array.isArray(args.values) ? args.values : [];
              if (values.some(value => !guardedSignupChoice(String(ref), value, choiceOptions))) return { status: 'stopped', reason: 'Select a safe option' };
              args = { ref, values };
            }
          }
          const result = seen(await this.serviceCall(provider, name, { ...args, session_id: session }));
          if (refused) return finished();
          if ((name === 'operate_extract' || (name === 'operate_click' && args.capture !== undefined))
            && (result.status === 'stored' || result.storage === 'stored' || result.captured === true || Boolean(result.stored_credential))) {
            this.capturedThisSession.add(provider);
          }
          if (name === 'operate_observe') observation = result;
          return signupAgentResult(result);
        } finally { done(); }
      }
    }); } catch (error) {
      signal.throwIfAborted();
      if (!terminal() && latest.status !== 'needs_human') throw error;
    } finally { await queue; }
    return refused ?? latest;
  }
  runs = {
    timeout: async (provider: string, url = PROVIDERS[provider]) => {
      if (!this.serviceSignal(provider).aborted) {
        const id = registryEntry(this.options.registry?.() ?? bundledRegistry, provider, url)?.id ?? provider;
        this.options.signedUp?.(id, false);
      }
      await this.finishSession(provider);
    },
    start: async (input: ProvisionInput) => {
      const entry = resolveRegistryMigrations(this.options.registry?.() ?? bundledRegistry).adapters.find(adapter => adapter.id === input.service);
      if (isDeclarativeAdapter(entry) && entry.declarative.compatibleApi?.setup?.keyName === 'utc-minute') {
        this.signupFacts.set(input.service, { key_name: utcMinuteKeyName() });
      }
      return this.drive(input.service as Provider);
    },
    get: async (id: string) => { const result = await this.drive(id as Provider); return { state: result.run.state, ...(result.approval_url ? { approval_url: result.approval_url } : {}), ...(result.reason ? { reason: result.reason } : {}), ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) }; }
  };
  async close() {
    this.closed = true;
    this.shutdown.abort();
    await Promise.allSettled([...this.pending]);
    await Promise.allSettled([...this.sessions.keys()].map(provider => this.finishSession(provider)));
    await this.client.close();
  }
}

export async function bootstrapKilo(
  squire: SetupSquire,
  directory: string,
  notify: (line: string) => void,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {}
) {
  const result = await setupProviders(squire, {
    addGrant: async (_provider, grant) => {
      const validated = validateProviderGrant(grant);
      await verifyKiloGrant(validated, options);
      let directOrigin: string | undefined;
      try { directOrigin = validateDirectOrigin('kilo', validated.base_url); } catch { /* Squire egress grant. */ }
      if (directOrigin) {
        await writeVaultEntry('kilo', { api_key: validated.token, origin: directOrigin, source: 'squire' }, directory);
        await rm(join(directory, 'kilo.json'), { force: true });
      } else {
        await writePrivateProviderGrant('kilo', validated, directory);
        // Remove any dead local vault entry so the verified egress grant is read.
        const vaulted = await readVaultGrant('kilo', directory).catch(() => undefined);
        if (vaulted && await isDeadGrant(directory, 'kilo', vaulted)) {
          await deleteVaultEntry('kilo', directory).catch(() => {});
        }
      }
      await clearDeadKeys(directory, 'kilo').catch(() => {});
    }
  }, { providers: ['kilo'], notify, directory, ...(options.signal ? { signal: options.signal } : {}) });
  if (result.dropped.length) throw new SetupFailure('no verified Kilo credential');
}

export async function setup(notify = console.log, providers: string[] = [], options: { squire?: SetupSquire; signal?: AbortSignal; directory?: string; background?: boolean; connect?: () => Promise<void>; upgradeBeatAPI?: boolean; registry?: () => Registry; exportToVault?: boolean; force?: boolean; onAccessReused?: (id: string) => void } = {}) {
  const retired = providers.find(provider => disabledAdapters.has(provider));
  if (retired) throw new Error(`${retired} routing is disabled. Run: usegrunt status`);
  const location = options.directory ?? configRoot();
  const currentRegistry = resolveRegistryMigrations(options.registry?.() ?? bundledRegistry);
  const ended = providers.find(id => isRegistryRetired(currentRegistry, id));
  if (ended) throw new Error(`${ended}: free offer is retired. Run: usegrunt status`);
  const unsupported = providers.find(id => !isSupportedRuntimeAdapter(id, currentRegistry));
  if (unsupported) throw new Error('Choose a supported Grunt provider. Run: usegrunt --help');
  // A provider that refused this account gets no new signup until the person
  // clears the refusal with `usegrunt add <provider> --force`.
  const refused: string[] = [];
  for (const provider of providers) {
    if (options.force) await clearProviderRefusal(location, provider);
    else if (await readProviderRefusal(location, provider)) refused.push(provider);
  }
  if (refused.length) {
    if (refused.length === providers.length) await assertProviderNotRefused(location, refused[0]!);
    for (const provider of refused) notify(`${provider}: skipped; it refused this account. Run usegrunt add ${provider} --force to retry`);
    providers = providers.filter(id => !refused.includes(id));
  }
  const extraPolicies = registryDataSharingPolicies(currentRegistry);
  const optedOut = dataSharingPolicies(providers, extraPolicies).filter(policy => !dataSharingAccepted(policy.provider, extraPolicies));
  if (optedOut.length) throw new Error(`${optedOut.map(policy => policy.name).join(', ')} data sharing is off (GRUNT_SETUP_NO_DATA_SHARING=1)`);
  const owned = options.squire ? undefined : new BrowserSquire({ directory: location, ...(options.signal ? { signal: options.signal } : {}), background: options.background, ...(options.registry ? { registry: options.registry } : {}) });
  if (options.squire instanceof BrowserSquire && options.registry) options.squire.useRegistry(options.registry);
  const squire = options.squire ?? owned!;
  const ensureConnected = async () => { if (options.connect) await options.connect(); else await owned?.connect(); };
  const signalOpt = options.signal ? { signal: options.signal } : {};
  const reuseOpt = options.onAccessReused ? { onAccessReused: options.onAccessReused } : {};
  const recordReuse = (id: string, result: unknown) => {
    if (result === 'reused') options.onAccessReused?.(id);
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
        directory: location, notify, signal: options.signal, ...reuseOpt,
        ...(options.background !== undefined ? { background: options.background } : {}),
        ...(options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {})
      }));
    }
    if (!providers.length) return {};
    await consume('nvidia', async () => {
      const source = new Nvidia({ directory: location });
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
              await writeVaultEntry('nvidia', { api_key: grant.token, origin: validateDirectOrigin('nvidia', grant.base_url), source: 'squire' }, location);
              await rm(join(location, 'nvidia.json'), { force: true });
              return;
            }
            const vaulted = await readVaultGrant('nvidia', location).catch(() => undefined);
            if (vaulted && vaulted.base_url === grant.base_url && vaulted.token === grant.token) {
              await rm(join(location, 'nvidia.json'), { force: true });
            } else {
              await writeNvidiaGrant(grant, location);
            }
          }
        }, {
          providers: ['nvidia'], notify, directory: location, ...signalOpt, ...reuseOpt,
          ...(options.background !== undefined ? { background: options.background } : {}),
          ...(options.exportToVault !== undefined ? { exportToVault: options.exportToVault } : {})
        });
        if (result.dropped.length) throw new Error('NVIDIA setup incomplete; rerun usegrunt setup');
      } finally { await source.close(); }
    });
    if (providers.length) throw new Error(`Setup is unavailable for ${providers.join(', ')}. Run: usegrunt status`);
    return {};
  } catch (error) {
    if (error instanceof Error && !('cmd' in error)) throw error;
    throw new Error('Provider setup failed; run npx usegrunt setup again');
  } finally { await owned?.close(); }
}
