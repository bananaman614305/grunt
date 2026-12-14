import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateFileAtomic } from './private-file.js';
import { bootstrapKilo, BrowserSquire, setup } from './setup.js';
import type { SetupSquire } from './setup.js';
import { parallelMap, SETUP_CONCURRENCY } from './parallel.js';
import { bundledRegistry, findBundledOpenAiRoute, resolveRegistryMigrations, disabledAdapters, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired } from '../registry.js';
import type { Registry } from '../registry.js';
import { orderProviderCandidates } from './provider-selection.js';
import { openCodeApp, verifyOpenCode } from './opencode-app.js';
import { SourceError } from './source-contract.js';
import { registryDataSharingPolicies } from './data-sharing.js';
import { assertProviderNotRefused, isAccountRefusal, recordProviderRefusal } from './provider-refusal.js';
import { hasDeadKey } from './dead-key.js';
import { SQUIRE_CONNECT_COMMAND, gitInstallCommand, python312InstallCommand, uvInstallCommand } from './dependency-hints.js';
import type { SetupSession } from './setup-session.js';
import { runSignupAttempt } from './signup-attempt.js';
import type { SignupAttemptContext, SignupAttemptResult, SignupAttemptSquire, SignupAttemptVerifyResult } from './signup-attempt.js';

export type Signup = Pick<BrowserSquire, 'signup' | 'credentials'>;
interface FallbackProviderSpec {
  connect?: 'always' | 'unlessReuseOnly' | 'pass';
  requireRuns?: boolean;
  passBackground?: boolean;
  preferDirectFailureReason?: boolean;
  success?: string;
  failure: string | ((reason: string | undefined) => string);
}

const FALLBACK_SPECS: Record<string, FallbackProviderSpec> = {
  'antseed-vikey': {
    success: 'Antseed Vikey: private zero-price buyer connected; functional verification remains required',
    failure: 'Antseed Vikey setup unavailable on this platform or buyer configuration; other routes remain available.'
  },
  freepi: {
    connect: 'unlessReuseOnly', passBackground: true,
    success: 'Free-Pi: public-project free access connected under the approved data terms',
    failure: 'Free-Pi setup needs attention; other free sources continue.'
  },
  'reflection-beam': {
    success: 'Reflection Beam: anonymous free access verified',
    failure: 'Reflection Beam free check failed; other routes remain available.'
  },
  fikra: {
    connect: 'pass', passBackground: true,
    failure: 'fikra: temporary free setup pending; other routes remain available.'
  },
  cloudflare: {
    connect: 'pass', passBackground: true,
    failure: 'Cloudflare Workers AI setup is pending: it needs a Cloudflare API token with Workers AI access in the local Grunt vault (usegrunt vault set cloudflare). Other routes remain available.'
  },
  ifm: {
    connect: 'pass', passBackground: true,
    failure: () => `IFM setup is pending: it needs a key you created yourself in Trusty Squire (${SQUIRE_CONNECT_COMMAND}), then run usegrunt add ifm. Other routes remain available.`
  },
  crowllm: {
    connect: 'pass', passBackground: true,
    failure: 'CrowLLM free setup is pending. Run usegrunt add crowllm to retry; other routes remain available.'
  },
  numes: {
    connect: 'pass', passBackground: true,
    failure: 'Numes free setup is pending. Run usegrunt add numes to retry; other routes remain available.'
  },
  'mistral-vibe': {
    connect: 'always',
    success: 'Mistral Vibe: native free GLM 5.3 Flash access connected through Squire',
    failure: () => {
      const py312 = python312InstallCommand();
      return py312
        ? `Mistral Vibe native free setup incomplete. Install uv (${uvInstallCommand()}) or Python 3.12+ (${py312}) if missing, then rerun usegrunt setup; other routes remain available.`
        : `Mistral Vibe native free setup incomplete. Install uv (${uvInstallCommand()}) if missing, then rerun usegrunt setup; other routes remain available.`;
    }
  },
  livekit: {
    connect: 'always',
    success: 'LiveKit: native free Build DeepSeek V4.1 Flash access connected through Squire',
    failure: 'LiveKit free Build signup or native CLI pairing incomplete. Rerun usegrunt setup; other routes remain available.'
  },
  pollinations: {
    connect: 'unlessReuseOnly', passBackground: true,
    success: 'Pollinations: community GLM 5.3 Flash access connected through Squire',
    failure: 'Pollinations free setup incomplete. Rerun usegrunt setup to resume; other routes remain available.'
  },
  beatapi: {
    connect: 'unlessReuseOnly', passBackground: true,
    success: 'BeatAPI: verified free access connected through Squire',
    failure: 'BeatAPI free setup incomplete. Rerun usegrunt setup to resume; other routes remain available.'
  },
  perch: {
    connect: 'unlessReuseOnly', passBackground: true,
    success: 'Perch: Starter DeepSeek access connected',
    failure: 'Perch Starter setup needs attention. Rerun usegrunt setup; other free routes continue.'
  },
  nous: {
    connect: 'pass', passBackground: true, preferDirectFailureReason: true,
    failure: () => {
      const gitCmd = gitInstallCommand();
      const installHint = gitCmd.includes('case ')
        ? `Install uv (${uvInstallCommand()}) and locate your Git package (${gitCmd})`
        : `If uv or Git is missing, run: ${gitCmd} && ${uvInstallCommand()}`;
      return `Nous setup needs Hermes device approval or an official Hermes installation. ${installHint}, then run usegrunt add nous; other free routes continue.`;
    }
  },
  nvidia: {
    connect: 'always', requireRuns: true,
    success: 'NVIDIA: free DeepSeek V4.1 Flash API access connected through Squire',
    failure: 'NVIDIA setup incomplete. Rerun usegrunt setup to resume; other routes remain available.'
  }
};

export async function setupFallbacks(options: {
  directory: string;
  run(binary: string, args: string[], interactive?: boolean): Promise<void>;
  notify(line: string): void;
  squire?: Signup & Partial<Pick<SetupSquire, 'runs' | 'cancelSignup'>> & SignupAttemptSquire;
  setupProvider?: typeof setup;
  verify?: () => Promise<void>;
  adapters?: string[];
  connect?: () => Promise<void>;
  signal?: AbortSignal;
  background?: boolean;
  acquire?: boolean;
  kiloAccount?: boolean;
  session?: SetupSession;
  claimLease?: boolean;
  verifyAttempt?: (input: { id: string; reused: boolean; signal: AbortSignal }) => Promise<SignupAttemptVerifyResult | void>;
  // The synced registry; signup hints follow it.
  registry?: () => Registry;
  signedUp?: (id: string, ok: boolean) => void;
  onSettled?: (id: string, available: boolean, reason?: string) => void | Promise<void>;
  onAttemptResult?: (result: SignupAttemptResult) => void | Promise<void>;
  onAccessReused?: (id: string) => void;
  onStarted?: (id: string) => void;
}) {
  const squire = options.squire ?? new BrowserSquire({ directory: options.directory, ...(options.signedUp ? { signedUp: options.signedUp } : {}), ...(options.signal ? { signal: options.signal } : {}), background: options.background, ...(options.registry ? { registry: options.registry } : {}) });
  if (options.registry && options.squire instanceof BrowserSquire) options.squire.useRegistry(options.registry);
  const owned = squire instanceof BrowserSquire && !options.squire;
  const reuseOnly = options.background === true && options.acquire !== true;
  const requested = [...new Set(options.adapters ?? ['opencode'])];
  const currentRegistry = resolveRegistryMigrations(options.registry?.() ?? bundledRegistry);
  // A registry may list account-based providers first. Keep their shared
  // browser login from occupying every worker before anonymous routes start.
  const execution = orderProviderCandidates(requested, currentRegistry, { allowAnonymousKilo: !options.kiloAccount });
  const extraPolicies = registryDataSharingPolicies(currentRegistry);
  // Reuse a grant created by an earlier setup before probing the free model.
  const savedConfig = join(options.directory, 'opencode-free.json');
  let hadSavedConfig = false;
  try { await access(savedConfig); process.env.OPENCODE_CONFIG = savedConfig; hadSavedConfig = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let connection: Promise<void> | undefined;
  const connect = () => connection ??= (async () => { if (options.connect) await options.connect(); else if (owned) await (squire as BrowserSquire).connect(); })();
  const installIfMissing = async (binary: string, pkg: string) => {
    try { await options.run(binary, ['--version']); return false; }
    catch { await options.run('npm', ['install', '--global', pkg]); return true; }
  };

  const results = new Map<string, SignupAttemptResult>();
  const callbacks: Promise<void>[] = [];
  const callbackFailures: unknown[] = [];

  const publishResult = (result: SignupAttemptResult) => {
    if (results.has(result.id)) return;
    results.set(result.id, result);
    const available = result.status === 'reused' || result.status === 'opened';
    if (result.status === 'reused') options.onAccessReused?.(result.id);
    if (options.onAttemptResult) {
      callbacks.push(Promise.resolve().then(() => options.onAttemptResult!(result))
        .catch(error => { callbackFailures.push(error); }));
    }
    if (options.onSettled) {
      // Observers may verify the daemon or configure coding tools. Start that
      // work immediately without holding a provider worker or rejecting early.
      callbacks.push(Promise.resolve().then(() => options.onSettled!(result.id, available && !options.signal?.aborted, result.reason))
        .catch(error => { callbackFailures.push(error); }));
    }
  };

  options.notify('Free routes run their own tools with your filesystem permissions in the working directory. Free model providers may retain prompts.');
  try {
    interface ProviderPlan {
      preferDirectFailureReason?: boolean;
      success?: string | (() => string | undefined);
      failure?: string | ((reason: string | undefined) => string);
      acquire: (context: SignupAttemptContext) => Promise<void>;
    }

    const planForSpec = (id: string, spec: FallbackProviderSpec): ProviderPlan => ({
      ...(spec.preferDirectFailureReason ? { preferDirectFailureReason: true } : {}),
      ...(spec.success ? { success: spec.success } : {}),
      failure: spec.failure,
      acquire: async context => {
        if (spec.connect === 'always' || (spec.connect === 'unlessReuseOnly' && !reuseOnly)) await connect();
        context.signal.throwIfAborted();
        if (spec.requireRuns && !squire.runs) throw new Error(`Provider signup requires Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
        await (options.setupProvider ?? setup)(options.notify, [id], {
          squire: squire as SetupSquire,
          directory: options.directory,
          skipPreflight: true,
          tracker: context.tracker,
          onAccessReused: () => context.markReused(),
          ...(spec.connect === 'pass' ? { connect } : {}),
          ...(spec.passBackground ? { background: reuseOnly } : {}),
          ...(options.registry ? { registry: options.registry } : {}),
          signal: context.signal
        });
      }
    });

    const planForProvider = (id: string): ProviderPlan | undefined => {
      if (Object.hasOwn(FALLBACK_SPECS, id)) return planForSpec(id, FALLBACK_SPECS[id]!);
      if (id === 'opencode') {
        return {
          success: 'OpenCode: free model answered',
          failure: 'OpenCode free model check failed or signup was refused. Rerun usegrunt setup after repairing OpenCode; other routes remain available.',
          acquire: async context => {
            const installed = await installIfMissing('opencode', 'opencode-ai');
            context.signal.throwIfAborted();
            const verify = options.verify ?? (() => verifyOpenCode(
              openCodeApp(options.directory, undefined, options.registry),
              AbortSignal.any([context.signal, AbortSignal.timeout(120000)])
            ));
            try {
              await verify();
              if (!installed || hadSavedConfig) context.markReused();
            } catch (error) {
              context.signal.throwIfAborted();
              if (isAccountRefusal(error)) throw await recordProviderRefusal(options.directory, 'opencode', error);
              if (!(error instanceof SourceError) || error.code !== 'logged_out') throw error;
              await connect();
              context.signal.throwIfAborted();
              const findCredential = async () => (await squire.credentials.list()).find(c => c.service?.trim().toLowerCase() === 'opencode'
                && c.auth_strategy !== 'username_password' && c.field_names.some(field => /^(?:api_?key|token|key)$/i.test(field)));
              let credential = await findCredential();
              let signedUpNow = false;
              if (!credential) {
                await assertProviderNotRefused(options.directory, 'opencode');
                signedUpNow = true;
                const goal = "Use the user's existing OpenCode account or sign up for free access. Capture the OpenCode Zen API key directly for this free account. Never include its value in your answer. No payment, paid plans, extra accounts or account switching. Stop if free access requires payment. Stop if human verification is required.";
                if (squire instanceof BrowserSquire) {
                  await squire.signup('opencode', 'https://opencode.ai/auth', goal, undefined, context.signal);
                } else {
                  await squire.signup('opencode', 'https://opencode.ai/auth', goal);
                }
                context.signal.throwIfAborted();
                credential = await findCredential();
              }
              if (!credential) throw new Error('No OpenCode access was created. Run: usegrunt add opencode');
              const grant = await squire.credentials.grant(credential.reference);
              context.signal.throwIfAborted();
              const path = join(options.directory, 'opencode-free.json');
              await context.tracker.trackFile(path, () => writePrivateFileAtomic(
                path,
                JSON.stringify({ provider: { opencode: { options: { baseURL: grant.base_url.replace(/\/$/, '') + '/zen/v1', apiKey: grant.token } } } }),
                { mode: 0o600, signal: context.signal }
              ));
              context.tracker.trackEnv('OPENCODE_CONFIG', path);
              context.signal.throwIfAborted();
              await verify();
              if (!signedUpNow) context.markReused();
            }
          }
        };
      }
      if (id === 'kilo') {
        let usedAccount = false;
        return {
          success: () => usedAccount ? undefined : 'Kilo: free model access verified without signup',
          failure: 'Kilo setup incomplete. Rerun usegrunt setup to resume; other routes remain available.',
          acquire: async context => {
            if (options.kiloAccount || await hasDeadKey(options.directory, 'kilo')) {
              usedAccount = true;
              await connect();
              context.signal.throwIfAborted();
              if (options.session?.useKiloAccount && !options.session.signal.aborted) {
                await options.session.useKiloAccount().catch(() => {});
              }
              const kiloOutcome = await bootstrapKilo(squire as SetupSquire, options.directory, options.notify, {
                signal: context.signal,
                onAccessReused: () => context.markReused(),
                tracker: context.tracker,
                skipPreflight: true
              });
              if (kiloOutcome === 'reused') context.markReused();
              return;
            }
            await (options.setupProvider ?? setup)(options.notify, ['kilo'], {
              squire: squire as SetupSquire,
              directory: options.directory,
              skipPreflight: true,
              tracker: context.tracker,
              onAccessReused: () => context.markReused(),
              ...(options.registry ? { registry: options.registry } : {}),
              signal: context.signal
            });
          }
        };
      }
      const declarative = currentRegistry.adapters.find(adapter => adapter.id === id);
      const notice = findBundledOpenAiRoute(id)?.setupNotice;
      const compatible = isDeclarativeAdapter(declarative) ? declarative.declarative.compatibleApi : undefined;
      if (notice && compatible?.setup) {
        return planForSpec(id, {
          connect: 'always',
          requireRuns: true,
          success: notice.success,
          failure: reason => notice.failure.replace('{reason}', () => String(reason))
        });
      }
      if (isDeclarativeAdapter(declarative) || isDeclarativeAppAdapter(declarative) || id === 'gemini') {
        return {
          failure: `${id}: ${id === 'gemini' ? '' : 'declarative '}free setup pending; other routes remain available.`,
          acquire: async context => {
            await (options.setupProvider ?? setup)(options.notify, [id], {
              squire: squire as SetupSquire,
              directory: options.directory,
              connect,
              background: reuseOnly,
              skipPreflight: true,
              tracker: context.tracker,
              onAccessReused: () => context.markReused(),
              ...(options.registry ? { registry: options.registry } : {}),
              signal: context.signal
            });
          }
        };
      }
      return undefined;
    };

    let failure: { error: unknown } | undefined;
    try {
      await parallelMap(execution, async id => {
        const liveRegistry = options.registry?.() ?? currentRegistry;
        const plan = planForProvider(id);
        if (!plan && !disabledAdapters.has(id) && !isRegistryRetired(liveRegistry, id)) {
          if (options.session && !options.claimLease && !options.session.signal.aborted) {
            await options.session.hold?.(id).catch(() => {});
          }
          publishResult({ id, status: 'failed', reused: false, stage: 'preflight' });
          throw new Error('Unsupported vetted adapter. Run: usegrunt --help');
        }
        const result = await runSignupAttempt({
          id,
          directory: options.directory,
          registry: liveRegistry,
          extraPolicies,
          ...(options.session ? { session: options.session } : {}),
          ...(options.claimLease ? { claimLease: true } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
          squire,
          notify: options.notify,
          ...(options.onStarted ? { onStarted: options.onStarted } : {}),
          ...(plan?.preferDirectFailureReason ? { preferDirectFailureReason: true } : {}),
          acquire: plan ? plan.acquire : async () => ({ status: 'failed', reason: 'unsupported adapter' }),
          ...(options.verifyAttempt ? { verify: options.verifyAttempt } : {})
        });
        if (result.status === 'reused' || result.status === 'opened') {
          const message = typeof plan?.success === 'function' ? plan.success() : plan?.success;
          if (message) options.notify(message);
        } else if (result.stage !== 'preflight' && result.status !== 'cancelled' && plan?.failure) {
          options.notify(typeof plan.failure === 'function' ? plan.failure(result.reason) : plan.failure);
        }
        publishResult(result);
      }, SETUP_CONCURRENCY, options.signal);
    } catch (error) { failure = { error }; }
    finally {
      // Cancellation can leave queued providers unstarted. Hold any owned leases
      // and publish cancelled outcomes while keeping the shared client alive until observers finish.
      for (const id of requested) {
        if (results.has(id)) continue;
        if (options.session && !options.claimLease && !options.session.signal.aborted) {
          await options.session.hold?.(id).catch(() => {});
        }
        publishResult({ id, status: 'cancelled', reused: false, reason: 'cancelled', stage: 'preflight' });
      }
      await Promise.all(callbacks);
    }
    if (failure) throw failure.error;
    options.signal?.throwIfAborted();
    if (callbackFailures.length) throw callbackFailures[0];
    return {
      unavailable: requested.filter(id => {
        const result = results.get(id);
        return !result || (result.status !== 'reused' && result.status !== 'opened');
      })
    };
  } finally { if (owned && connection) await (squire as BrowserSquire).close(); }
}
