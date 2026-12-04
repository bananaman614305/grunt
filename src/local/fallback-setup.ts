import { mkdir, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { bootstrapKilo, BrowserSquire, setup } from './setup.js';
import type { SetupSquire } from './setup.js';
import type { SignupAgent } from './signup-mcp.js';
import { parallelMap, SETUP_CONCURRENCY } from './parallel.js';
import { bundledRegistry, resolveRegistryMigrations, disabledAdapters, isDeclarativeAdapter, isDeclarativeAppAdapter, isRegistryRetired } from '../registry.js';
import type { Registry } from '../registry.js';
import { OpenCode } from './opencode.js';
import { Sources } from './source.js';
import { SourceError } from './source-contract.js';
import { DATA_SHARING_POLICIES, readDataSharingConsent, refreshDataSharingConsent, registryDataSharingPolicies, requiresDataSharing } from './data-sharing.js';
import type { Source } from './source-contract.js';
import { assertProviderNotRefused, isAccountRefusal, recordProviderRefusal } from './provider-refusal.js';
import { setupFailureReason } from './setup-failure.js';
import { SQUIRE_CONNECT_COMMAND, gitInstallCommand, python312InstallCommand, uvInstallCommand } from './dependency-hints.js';

export type Signup = Pick<BrowserSquire, 'signup' | 'credentials'>;
interface FallbackProviderSpec {
  connect?: 'always' | 'unlessReuseOnly' | 'pass';
  requireRuns?: boolean;
  passBackground?: boolean;
  passApproved?: boolean;
  preferDirectFailureReason?: boolean;
  success?: string;
  failure: string | ((reason: string | undefined) => string);
}

const FALLBACK_SPECS: Record<string, FallbackProviderSpec> = {
  'antseed-vikey': {
    passApproved: true,
    success: 'Antseed Vikey: private zero-price buyer connected; functional verification remains required',
    failure: 'Antseed Vikey setup unavailable on this platform or buyer configuration; other routes remain available.'
  },
  freepi: {
    connect: 'unlessReuseOnly', passBackground: true, passApproved: true,
    success: 'Free-Pi: public-project free access connected under the approved data terms',
    failure: 'Free-Pi setup needs attention; other free sources continue.'
  },
  'reflection-beam': {
    passApproved: true,
    success: 'Reflection Beam: anonymous free access verified',
    failure: 'Reflection Beam free check failed; other routes remain available.'
  },
  zro: {
    connect: 'always', requireRuns: true,
    success: 'Zro: daily free DeepSeek V4.1 Flash access connected through Squire',
    failure: 'Zro setup incomplete. Rerun usegrunt setup to resume; other routes remain available.'
  },
  fikra: {
    connect: 'pass', passBackground: true, passApproved: true,
    failure: 'fikra: temporary free setup pending; other routes remain available.'
  },
  cloudflare: {
    connect: 'pass', passBackground: true, passApproved: true,
    failure: 'Cloudflare Workers AI setup is pending: it needs a Cloudflare API token with Workers AI access in the local Grunt vault (usegrunt vault set cloudflare). Other routes remain available.'
  },
  ifm: {
    connect: 'pass', passBackground: true, passApproved: true,
    failure: () => `IFM setup is pending: it needs a key you created yourself in Trusty Squire (${SQUIRE_CONNECT_COMMAND}), then run usegrunt add ifm. Other routes remain available.`
  },
  crowllm: {
    connect: 'pass', passBackground: true, passApproved: true,
    failure: 'CrowLLM free setup is pending. Run usegrunt add crowllm to retry; other routes remain available.'
  },
  numes: {
    connect: 'pass', passBackground: true, passApproved: true,
    failure: 'Numes free setup is pending. Run usegrunt add numes to retry; other routes remain available.'
  },
  tokenharbor: {
    connect: 'always', requireRuns: true, passApproved: true,
    success: 'Token Harbor: approved free DeepSeek V4.1 Flash access connected through Squire',
    failure: 'Token Harbor setup incomplete or data sharing not approved. Run usegrunt setup to finish; other routes remain available.'
  },
  runcrate: {
    connect: 'always', requireRuns: true, passApproved: true,
    success: 'Runcrate: GitHub-verified weekly free DeepSeek V4.1 Flash access connected through Squire',
    failure: reason => `Runcrate free setup incomplete (${reason}); rerun usegrunt setup to resume. Other routes remain available.`
  },
  'mistral-vibe': {
    connect: 'always', passApproved: true,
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
    connect: 'unlessReuseOnly', passBackground: true, passApproved: true,
    success: 'Pollinations: community GLM 5.3 Flash access connected through Squire',
    failure: 'Pollinations free setup incomplete. Rerun usegrunt setup to resume; other routes remain available.'
  },
  beatapi: {
    connect: 'unlessReuseOnly', passBackground: true, passApproved: true,
    success: 'BeatAPI: verified free access connected through Squire',
    failure: 'BeatAPI free setup incomplete. Rerun usegrunt setup to resume; other routes remain available.'
  },
  perch: {
    connect: 'unlessReuseOnly', passBackground: true, passApproved: true,
    success: 'Perch: Starter DeepSeek access connected with optional data sharing and account memory off',
    failure: 'Perch Starter setup needs attention. Rerun usegrunt setup; other free routes continue.'
  },
  nous: {
    connect: 'pass', passBackground: true, passApproved: true, preferDirectFailureReason: true,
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

export async function verifyOpenCode(source: Source = new OpenCode(), signal = AbortSignal.timeout(120000)) {
  const sources = new Sources([source]);
  try {
    await sources.complete({ model: 'opencode', cwd: process.cwd(), messages: [{ role: 'user', content: 'Reply only: grunt is ready. Do not use tools or change files.' }], tools: [], stream: false }, signal);
  } finally { await sources.close(); }
}
export async function setupFallbacks(options: {
  directory: string;
  run(binary: string, args: string[], interactive?: boolean): Promise<void>;
  notify(line: string): void;
  squire?: Signup & Partial<Pick<SetupSquire, 'runs'>>;
  setupProvider?: typeof setup;
  verify?: () => Promise<void>;
  adapters?: string[];
  connect?: () => Promise<void>;
  signal?: AbortSignal;
  background?: boolean;
  acquire?: boolean;
  kiloAccount?: boolean;
  dataSharingApproved?: readonly string[];
  // The synced registry; signup hints follow it.
  registry?: () => Registry;
  signedUp?: (id: string, ok: boolean) => void;
  onSettled?: (id: string, available: boolean, reason?: string) => void | Promise<void>;
  onAccessReused?: (id: string) => void;
  onStarted?: (id: string) => void;
  // Fallback operator for an owned background browser (the router's driver).
  agent?: SignupAgent;
}) {
  const squire = options.squire ?? new BrowserSquire({ directory: options.directory, ...(options.signedUp ? { signedUp: options.signedUp } : {}), ...(options.signal ? { signal: options.signal } : {}), background: options.background, dataSharingApproved: options.dataSharingApproved ?? [], ...(options.agent ? { agent: options.agent } : {}), ...(options.registry ? { registry: options.registry } : {}) });
  if (options.registry && options.squire instanceof BrowserSquire) options.squire.useRegistry(options.registry);
  const owned = squire instanceof BrowserSquire && !options.squire;
  const reuseOnly = options.background === true && options.acquire !== true;
  const reuseOpt = options.onAccessReused ? { onAccessReused: options.onAccessReused } : {};
  const requested = [...new Set(options.adapters ?? ['opencode'])];
  // A registry may list account-based providers first. Keep their shared
  // browser login from occupying every worker before anonymous routes start.
  const anonymous = ['kilo', 'opencode'];
  const execution = [...anonymous.filter(id => requested.includes(id)), ...requested.filter(id => !anonymous.includes(id))];
  const unavailable = requested.filter(id => disabledAdapters.has(id));
  for (const id of unavailable) options.notify(`${id}: routing is disabled; other free services continue`);
  const currentRegistry = resolveRegistryMigrations(options.registry?.() ?? bundledRegistry);
  const extraPolicies = registryDataSharingPolicies(currentRegistry);
  const allPolicies = [...DATA_SHARING_POLICIES, ...extraPolicies];
  await refreshDataSharingConsent(options.directory, process.env, extraPolicies, requested);
  const approved = [...new Set([...(options.dataSharingApproved ?? []),
    ...await readDataSharingConsent(options.directory, allPolicies.map(policy => policy.provider), extraPolicies)])];
  if (squire instanceof BrowserSquire) squire.approveDataSharing(approved);
  // Reuse a grant created by an earlier setup before probing the free model.
  const savedConfig = join(options.directory, 'opencode-free.json');
  try { await access(savedConfig); process.env.OPENCODE_CONFIG = savedConfig; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  let connection: Promise<void> | undefined;
  const connect = () => connection ??= (async () => { if (options.connect) await options.connect(); else if (owned) await (squire as BrowserSquire).connect(); })();
  const installIfMissing = async (binary: string, pkg: string) => {
    try { await options.run(binary, ['--version']); return false; }
    catch { await options.run('npm', ['install', '--global', pkg]); return true; }
  };
  const settled = new Set<string>(), callbacks: Promise<void>[] = [], callbackFailures: unknown[] = [];
  const failures = new Map<string, string>();
  const failedSetup = (id: string, error: unknown) => {
    unavailable.push(id);
    const reason = (squire instanceof BrowserSquire ? squire.signupFailure(id) : undefined) ?? setupFailureReason(error);
    failures.set(id, reason);
    if (process.env.GRUNT_SETUP_DEBUG === '1') {
      const detail = squire instanceof BrowserSquire ? squire.signupFailureDetail(id) : undefined;
      console.error(`grunt setup: ${id}: ${reason}${detail ? ` (squire ${detail})` : ''}`);
    }
  };
  const onSettled = (id: string, available: boolean) => {
    if (!options.onSettled || settled.has(id)) return;
    settled.add(id);
    // Observers may verify the daemon or configure coding tools. Start that
    // work immediately without holding a provider worker or rejecting early.
    callbacks.push(Promise.resolve().then(() => options.onSettled!(id, available && !options.signal?.aborted, failures.get(id)))
      .catch(error => { callbackFailures.push(error); }));
  };
  options.notify('Free routes run their own tools with your filesystem permissions in the working directory. Free model providers may retain prompts.');
  try {
    const runSpec = async (id: string, spec: FallbackProviderSpec) => {
      try {
        if (spec.connect === 'always' || (spec.connect === 'unlessReuseOnly' && !reuseOnly)) await connect();
        if (spec.requireRuns && !squire.runs) throw new Error(`Provider signup requires Squire. Run: ${SQUIRE_CONNECT_COMMAND}`);
        await (options.setupProvider ?? setup)(options.notify, [id], {
          squire: squire as SetupSquire,
          directory: options.directory,
          ...reuseOpt,
          ...(spec.connect === 'pass' ? { connect } : {}),
          ...(spec.passBackground ? { background: reuseOnly } : {}),
          ...(spec.passApproved ? { dataSharingApproved: approved } : {}),
          ...(options.registry ? { registry: options.registry } : {}),
          ...(options.signal ? { signal: options.signal } : {})
        });
        if (spec.success) options.notify(spec.success);
      } catch (error) {
        if (spec.preferDirectFailureReason) {
          unavailable.push(id);
          // Prefer the Nous reason over Squire's browser reason: the table shows
          // that the person needs to finish the Nous login.
          failures.set(id, setupFailureReason(error));
        } else {
          failedSetup(id, error);
        }
        options.notify(typeof spec.failure === 'function' ? spec.failure(failures.get(id)) : spec.failure);
      }
    };
    const tasks: Record<string, () => Promise<void>> = {
      ...Object.fromEntries(Object.entries(FALLBACK_SPECS).map(([id, spec]) => [id, () => runSpec(id, spec)])),
      opencode: async () => { try {
        const installed = await installIfMissing('opencode', 'opencode-ai');
        const verify = options.verify ?? (() => verifyOpenCode(new OpenCode(), options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000)));
        try {
          await verify();
          if (!installed) options.onAccessReused?.('opencode');
        }
        catch (error) {
          if (isAccountRefusal(error)) throw await recordProviderRefusal(options.directory, 'opencode', error);
          if (!(error instanceof SourceError) || error.code !== 'logged_out') throw error;
          await connect();
          const findCredential = async () => (await squire.credentials.list()).find(c => c.service?.trim().toLowerCase() === 'opencode'
            && c.auth_strategy !== 'username_password' && c.field_names.some(field => /^(?:api_?key|token|key)$/i.test(field)));
          let credential = await findCredential();
          if (!credential) {
            await assertProviderNotRefused(options.directory, 'opencode');
            await squire.signup('opencode', 'https://opencode.ai/auth', "Use the user's existing OpenCode account or sign up for free access. Use operate_extract to store an OpenCode Zen API key directly in this user's Squire vault under service opencode. Never include its value in your answer. No payment, paid plans, extra accounts or account switching. Stop if free access requires payment. Report human verification for browser handoff; do not bypass it.");
            credential = await findCredential();
          }
          if (!credential) throw new Error('No OpenCode access was created. Run: usegrunt add opencode');
          const grant = await squire.credentials.grant(credential.reference);
          const path = join(options.directory, 'opencode-free.json');
          await mkdir(options.directory, { recursive: true, mode: 0o700 });
          await writeFile(path, JSON.stringify({ provider: { opencode: { options: { baseURL: grant.base_url.replace(/\/$/, '') + '/zen/v1', apiKey: grant.token } } } }), { mode: 0o600 });
          process.env.OPENCODE_CONFIG = path;
          await verify();
        }
        options.notify('OpenCode: free model answered');
      } catch (error) {
        failedSetup('opencode', error);
        options.notify('OpenCode free model check failed or signup was refused. Rerun usegrunt setup after repairing OpenCode; other routes remain available.');
      } },
      kilo: async () => { try {
        if (options.kiloAccount) {
          await connect();
          await bootstrapKilo(squire as SetupSquire, options.directory, options.notify);
          return;
        }
        await (options.setupProvider ?? setup)(options.notify, ['kilo'], { squire: squire as SetupSquire, directory: options.directory, dataSharingApproved: approved, ...(options.registry ? { registry: options.registry } : {}), ...(options.signal ? { signal: options.signal } : {}) });
        options.notify('Kilo: free model access verified without signup');
      } catch (error) {
        failedSetup('kilo', error);
        options.notify('Kilo setup incomplete. Rerun usegrunt setup to resume; other routes remain available.');
      } }
    };
    let failure: { error: unknown } | undefined;
    try {
      await parallelMap(execution, async id => {
        let available = false;
        try {
          if (disabledAdapters.has(id)) return;
          if (isRegistryRetired(options.registry?.() ?? currentRegistry, id)) {
            unavailable.push(id);
            failures.set(id, 'free offer is retired');
            return;
          }
          try { await assertProviderNotRefused(options.directory, id); }
          catch (error) { failedSetup(id, error); return; }
          options.onStarted?.(id);
          if (requiresDataSharing(id, extraPolicies) && !approved.includes(id)) {
            failures.set(id, 'approval required');
            unavailable.push(id);
            options.notify(`${id}: skipped until the grouped data-sharing approval is granted`);
            return;
          }
          const declarative = currentRegistry.adapters.find(adapter => adapter.id === id);
          const task = tasks[id] ?? (isDeclarativeAdapter(declarative) || isDeclarativeAppAdapter(declarative) || id === 'gemini' ? async () => { try {
            await (options.setupProvider ?? setup)(options.notify, [id], { squire: squire as SetupSquire, directory: options.directory,
              connect, background: reuseOnly, dataSharingApproved: approved, ...reuseOpt,
              ...(options.registry ? { registry: options.registry } : {}),
              ...(options.signal ? { signal: options.signal } : {}) });
          } catch (error) {
            failedSetup(id, error);
            options.notify(`${id}: ${id === 'gemini' ? '' : 'declarative '}free setup pending; other routes remain available.`);
          } } : undefined);
          if (!task) throw new Error('Unsupported vetted adapter. Run: usegrunt --help');
          await task();
          available = !unavailable.includes(id);
        } finally { onSettled(id, available); }
      }, SETUP_CONCURRENCY, options.signal);
    } catch (error) { failure = { error }; }
    finally {
      // Cancellation can leave queued providers unstarted. Settle those as
      // unavailable and keep the shared client alive until observers finish.
      for (const id of requested) onSettled(id, false);
      await Promise.all(callbacks);
    }
    if (failure) throw failure.error;
    options.signal?.throwIfAborted();
    if (callbackFailures.length) throw callbackFailures[0];
    return { unavailable: requested.filter(id => unavailable.includes(id)) };
  } finally { if (owned && connection) await (squire as BrowserSquire).close(); }
}
