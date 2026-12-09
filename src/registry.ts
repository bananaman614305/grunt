import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ipaddr from 'ipaddr.js';
import { benchmarkRejects, dispatchGate, findModelRecord, gradeModel, LEGACY_BENCHMARK_BOARDS, MIN_SERVED_CONTEXT, modelRecordWarnings, readModelRecords, servedContextReading, type ModelRecord, type ModelVerdict } from './model-gate.js';
import { isQuotaPolicy, type QuotaPolicy } from './quota-policy-schema.js';

export const DECLARATIVE_OPENAI_INSTALL = 'declarative:openai';
export const DECLARATIVE_APP_INSTALL = 'declarative:app';
export const FUTURE_DECLARATIVE_INSTALL = /^declarative:[a-z][a-z0-9-]{0,31}$/;
export const DECLARATIVE_ZERO_PRICE_CHECKS = ['none', 'models_catalog'] as const;
export type DeclarativeZeroPriceCheck = typeof DECLARATIVE_ZERO_PRICE_CHECKS[number];
export const DECLARATIVE_APP_EXECUTIONS = ['inference', 'delegated'] as const;
export type DeclarativeAppExecution = typeof DECLARATIVE_APP_EXECUTIONS[number];
export const DECLARATIVE_APP_PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const;
export type DeclarativeAppPlatform = typeof DECLARATIVE_APP_PLATFORMS[number];

type MetadataScalar = string | number | boolean | null;
export interface DeclarativeMetadataCheck {
  equals?: Record<string, MetadataScalar>;
  equalsIfPresent?: Record<string, MetadataScalar>;
  includes?: Record<string, string>;
  includesIfPresent?: Record<string, string>;
  zero?: string[];
  headers?: Record<string, string | null>;
  minInteger?: Record<string, number>;
  freshness?: { path: string; maxAgeMs: number };
}
export interface DeclarativeAccountCheck extends DeclarativeMetadataCheck {
  path: string;
  availabilityOnly?: boolean;
  maxBytes?: number;
}
export interface DeclarativeDailyQuota {
  from: 'account' | 'modelsHeaders';
  limit: string;
  used: string;
  remaining: string;
  reset: string;
  tokens: number;
  boundedRequest?: boolean;
}
export interface DeclarativeStreamTiming {
  // Legacy registry fields for older runtimes. This runtime reads only slowUpstream.
  firstOutputMs: number;
  idleMs: number;
  slowUpstream: { baseSeconds: number; maxSeconds: number };
}

export interface DeclarativeFreeOfferGate {
  url: string;
  active: string;
  model: string;
  checkedAt: string;
  expiresAt: string;
  maxAgeMs: number;
  budgets: { used: string; cap: string; integer?: boolean }[];
}

export interface DeclarativeGrantReceipt {
  requiredTrue: string[];
  allowPreviousCredential?: boolean;
}

export interface DeclarativeAllowanceWindow {
  path: string;
  enabled: string;
  exhausted: string;
  start: string;
  reset: string[];
  staleSeconds: number;
}

export interface DeclarativeAccountPath {
  prefix: string;
  suffix: string;
  field: string;
  discoveryPath: string;
  catalogPath: string;
  catalogQuery: string;
  catalogSearch: string;
}

export interface DeclarativeBillingCheck {
  path: string;
  unwrapData?: boolean;
  equals?: Record<string, MetadataScalar>;
  zeroIfPresent?: string[];
  requireOne?: string[];
  emptyArrayAt?: string[];
}

// Existing OpenAI-compatible routes retain their wire and completion contracts.
export interface DeclarativeCompatibleApi {
  modelAttestation?: 'deepseek-v4.1';
  servedModelAliases?: string[];
  preserveFinish?: boolean;
  reportStream?: boolean;
  liveHealthProbe?: boolean;
  catalogAvailabilityPath?: string;
  receipt?: DeclarativeGrantReceipt;
  billingChecks?: DeclarativeBillingCheck[];
  allowance?: DeclarativeAllowanceWindow;
  accountPath?: DeclarativeAccountPath;
  dailyAllocationError?: number;
  setup?: {
    label: string;
    hosts: string[];
    oauth?: 'github' | 'google';
    keyName?: 'utc-minute';
  };
  noConsent?: boolean;
}

export const DECLARATIVE_REASONING_PARAMS = ['reasoning_effort', 'thinking', 'reasoning'] as const;
export type DeclarativeReasoningParam = typeof DECLARATIVE_REASONING_PARAMS[number];
export interface DeclarativeReasoningConfig {
  history?: boolean;
  param?: DeclarativeReasoningParam;
}

export interface DeclarativeOpenAiConfig {
  baseUrl: string;
  apiPath: string;
  modelsEndpoint?: string;
  zeroPriceCheck: DeclarativeZeroPriceCheck;
  stream?: boolean;
  disclosure: string;
  policyVersion: string;
  policyUrl: string;
  name?: string;
  minContextLength?: number;
  account?: DeclarativeAccountCheck;
  catalog?: DeclarativeMetadataCheck;
  dailyQuotaError?: string;
  publicContextOnly?: boolean;
  directKeyPrefix?: string;
  setupInstructions?: string;
  setupKeyName?: string;
  reuseAccountKey?: boolean;
  requirePrimaryHost?: boolean;
  vaultHosts?: string[];
  legacyCredential?: { service: string; label: string };
  streamFallback?: boolean;
  relaxedStreamFinish?: boolean;
  strictJsonFinish?: boolean;
  timeoutMs?: number;
  dailyQuota?: DeclarativeDailyQuota;
  preflightCacheMs?: number;
  streamTiming?: DeclarativeStreamTiming;
  maxRequestBytes?: number;
  verifyToolSchema?: boolean;
  verifyTokenUsage?: boolean;
  rejectResponseHeaders?: string[];
  vaultService?: string;
  implicitConsent?: boolean;
  compatibleApi?: DeclarativeCompatibleApi;
  quotaPolicy?: QuotaPolicy;
  freeOfferGate?: DeclarativeFreeOfferGate;
  anonymousGateway?: 'kilo';
  reasoning?: DeclarativeReasoningConfig;
}

export type DeclarativeAppInstaller =
  | { type: 'npm'; package: string; bin: string; version?: string; allowPostinstall?: boolean }
  | { type: 'uv'; package: string; bin: string; version?: string }
  | { type: 'archive'; urls: Partial<Record<DeclarativeAppPlatform, string>>; bin: string; format?: 'tar.gz' | 'zip' };

export interface DeclarativeAppExpectStep {
  match: string;
  send: string;
}

export interface DeclarativeAppTerminalStep {
  waitFor: string;
  type?: { text: string } | { vault: string };
  submit?: boolean;
  openBrowser?: boolean;
}

interface DeclarativeAppBrowserTarget {
  allowedOrigins: string[];
  urlPattern?: string;
}

export type DeclarativeAppAuth =
  | { type: 'none'; statusArgs?: string[]; statusMatch?: string; authFile?: string }
  | {
      type: 'terminal';
      command: string[];
      steps: DeclarativeAppTerminalStep[];
      errorPattern?: string;
      stepTimeoutMs?: number;
      browser?: DeclarativeAppBrowserTarget;
      logoutArgs?: string[];
      statusArgs?: string[];
      statusMatch?: string;
      authFile?: string;
    }
  | {
      type: 'browser-url';
      command: string[];
      allowedOrigins: string[];
      urlPattern?: string;
      pty?: boolean;
      expect?: DeclarativeAppExpectStep[];
      logoutArgs?: string[];
      statusArgs?: string[];
      statusMatch?: string;
      authFile?: string;
    }
  | {
      type: 'device-code';
      command: string[];
      allowedOrigins: string[];
      urlPattern?: string;
      codePattern: string;
      codeQueryParam?: string;
      pty?: boolean;
      logoutArgs?: string[];
      statusArgs?: string[];
      statusMatch?: string;
      authFile?: string;
    };

export interface DeclarativeAppOneshotOutput {
  format: 'plain' | 'json' | 'jsonl';
  textPath?: string;
  sessionIdPath?: string;
  eventTypeField?: string;
  eventTypeValue?: string;
}

export interface DeclarativeAppErrorPatterns {
  quota?: string;
  loggedOut?: string;
  refused?: string;
}

const declarativeAppTransportTypes = new Set(['oneshot-exec', 'acp', 'local-http', 'pty-tui']);

export type DeclarativeAppTransport =
  | {
      type: 'oneshot-exec';
      args: string[];
      promptInput: 'arg' | 'stdin' | 'file';
      resumeArgs?: string[];
      output: DeclarativeAppOneshotOutput;
      errors?: DeclarativeAppErrorPatterns;
    }
  | {
      type: 'acp';
      args: string[];
      modelOption?: string;
      modelProvider?: string;
      mode?: string;
      errors?: DeclarativeAppErrorPatterns;
    }
  | {
      type: 'local-http';
      args: string[];
      urlPattern?: string;
      portPattern?: string;
      apiPath: string;
      healthPath?: string;
      startupTimeoutMs?: number;
      idleTimeoutMs?: number;
      errors?: DeclarativeAppErrorPatterns;
    }
  | {
      type: 'pty-tui';
      args: string[];
      readyPattern?: string;
      promptPattern?: string;
      settleMs?: number;
      submit?: 'bracketed-paste';
      // After the prompt is sent, the first screen match of each step is
      // answered once by typing `send` and pressing Enter (`send` may be empty).
      answers?: DeclarativeAppExpectStep[];
      // `path` may use `*` for whole directory segments; each resolves to the
      // most recently modified directory. `completePath` must be truthy before
      // the reply is accepted. A non-empty string at `errorPath` is the CLI's own
      // error report; it is classified with `errors` as soon as it appears.
      output: { type: 'persisted-json'; path: string; textPath: string; completePath?: string; errorPath?: string }
        | { type: 'screen-idle'; textPattern: string; completion?: 'prompt' | 'exit' };
      errors?: DeclarativeAppErrorPatterns;
    };

// Native client-tool delivery over MCP. `copilot-http` passes the server through
// Copilot CLI flags. `config-file` writes a standard `mcpServers` JSON file with one
// HTTP server at `path` inside the request's work directory (the CLI's project
// folder), for CLIs that read project-level MCP config.
// The file a oneshot-exec app with file input reads its prompt from, in the work directory.
// Config paths compare against it case-insensitively for case-insensitive volumes.
export const DECLARATIVE_APP_PROMPT_FILE = 'prompt.txt';
export type DeclarativeAppMcpToolProxy = 'copilot-http' | 'acp-http' | { type: 'config-file'; path: string } | { type: 'hermes-profile' };

export interface DeclarativeAppConfig {
  mcpToolProxy?: DeclarativeAppMcpToolProxy;
  execution: DeclarativeAppExecution;
  installer: DeclarativeAppInstaller;
  auth: DeclarativeAppAuth;
  transport: DeclarativeAppTransport;
  seedFiles?: Record<string, string>;
  env?: Record<string, string>;
  disclosure: string;
  policyVersion: string;
  policyUrl: string;
  name?: string;
  timeoutMs?: number;
}

export interface Adapter {
  id: string;
  kind: 'agent' | 'model';
  tier: 'stable' | 'experimental';
  weight: number;
  modalities: ('text' | 'image')[];
  install: string;
  signup?: string;
  model?: string;
  models?: string[];
  trialOnly?: true;
  status?: 'active' | 'expiring' | 'inactive';
  expires?: string;
  // Optional page-by-page notes for the free signup: the controls to press and
  // the Grunt-supplied values to type, in order. Appended to Squire's drive goal.
  hints?: string;
  // Validated configuration for declarative:openai entries. Never carries code or commands.
  declarative?: DeclarativeOpenAiConfig;
  // Validated configuration for sandboxed declarative:app CLI entries.
  declarativeApp?: DeclarativeAppConfig;
}
export type DeclarativeAdapter = Adapter & {
  kind: 'model';
  install: typeof DECLARATIVE_OPENAI_INSTALL;
  model: string;
  signup: string;
  declarative: DeclarativeOpenAiConfig;
};
export type DeclarativeAppAdapter = Adapter & {
  install: typeof DECLARATIVE_APP_INSTALL;
  declarativeApp: DeclarativeAppConfig;
};
// A provider listed in the registry before Grunt ships an adapter for it. Every
// client ignores this list; the provider scout ships adapters from it.
export const CANDIDATE_BLOCKED_GATE_REASONS = ['card', 'phone'] as const;
export type CandidateBlockedGateReason = typeof CANDIDATE_BLOCKED_GATE_REASONS[number];
export interface CandidateBlockedGate { reason: CandidateBlockedGateReason; checkedAt: string; notes?: string }
export interface Candidate { id: string; signup: string; hints: string; name?: string; models?: string[]; docs?: string; notes?: string; blockedGate?: CandidateBlockedGate }
export interface NativeBrowserAuth {
  url: string;
  query?: { field: string; pattern?: string; only?: boolean };
  goal: string;
}

export interface Registry {
  modelFamilies?: ModelFamily[];
  version: 1;
  published: string;
  adapters: Adapter[];
  candidates?: Candidate[];
  retired?: string[];
  declarativeMigrations?: Record<string, DeclarativeOpenAiConfig>;
  openAiMigrations?: Record<string, DeclarativeOpenAiConfig>;
  nativeBrowserAuth?: Record<string, NativeBrowserAuth>;
}
export interface RegistryError { field: string; rule: string }
// The schema constants below are shared by the validator and the published agent instructions.
export const ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const NPM_INSTALL = /^npm:[a-z0-9@/._-]+$/;
export const PUBLISHED_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
export const DAY_PATTERN = /^\d{4}-\d\d-\d\d$/;
export const POLICY_VERSION_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const HINTS_MAX = 2000;
export const NOTES_MAX = 500;
export const NAME_MAX = 100;
export const MODEL_MAX = 200;
export const API_PATH_MAX = 256;
export const DISCLOSURE_MAX = 1500;
export const MIN_CONTEXT_LENGTH_MAX = 10_000_000;
export const MODELS_MAX = 20;
export const ADAPTERS_MAX = 100;
export const CANDIDATES_MAX = 100;
export const KINDS = ['agent', 'model'] as const;
export const TIERS = ['stable', 'experimental'] as const;
export const MODALITIES = ['text', 'image'] as const;
// Each row of registry/models.json is a model record (src/model-gate.ts).
// Released clients read only `family` and `aliases` from it.
export type ModelFamily = ModelRecord;
const readModelFamilies = readModelRecords;
const packagedModels = new URL('./registry/models.json', import.meta.url);
declare const GRUNT_MODEL_FAMILIES: unknown;
export const bundledModels = readModelFamilies(typeof GRUNT_MODEL_FAMILIES !== 'undefined' ? GRUNT_MODEL_FAMILIES : JSON.parse(readFileSync(existsSync(packagedModels) ? packagedModels : new URL('../registry/models.json', import.meta.url), 'utf8')));
// Routing weight does not affect the installed configuration exercised by the probe.
export function qualificationFingerprint(adapter: Adapter): string {
  const { weight: _weight, ...settings } = adapter;
  const serialized = JSON.stringify(settings, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(serialized).digest('hex');
}
function adapterModels(adapter: Adapter | undefined): string[] {
  return adapter?.models ?? (adapter?.model ? [adapter.model] : []);
}
// OpenCode selects from its live free pool. Other declarative apps and
// declarative APIs without catalog or offer-gate selection use their pinned model.
export function selectableModels(adapter: Adapter | undefined): string[] {
  if (!adapter) return [];
  if (adapter.id === 'opencode') return adapterModels(adapter);
  if (isDeclarativeAppAdapter(adapter)) return adapter.model ? [adapter.model] : (adapter.models ?? []);
  if (isDeclarativeAdapter(adapter)) {
    const config = adapter.declarative;
    if (!config.modelsEndpoint && !config.freeOfferGate && !config.compatibleApi?.catalogAvailabilityPath) {
      return [adapter.model];
    }
  }
  return adapterModels(adapter);
}
// Every model the adapter can dispatch, graded with the context its provider
// serves when that is known, else the registry's value.
export function modelGrades(source: string | Adapter, registry: Registry = bundledRegistry): { model: string; verdict: ModelVerdict }[] {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  const records = registry.modelFamilies ?? bundledModels;
  return selectableModels(adapter).map(model => {
    const reading = adapter ? servedContextReading(adapter.id, model) : undefined;
    const verdict = gradeModel(model, records, reading?.stale ? undefined : reading?.tokens, reading?.stale);
    if (adapter?.trialOnly && verdict.grade === 'admitted') {
      return { model, verdict: { grade: 'trial', reason: 'served model benchmark unverified' } };
    }
    return { model, verdict };
  });
}
// True when a benchmark-qualified model on this adapter has a stale below-floor
// provider context reading, so vanilla routing should refresh metadata/catalog
// before deciding admission (inference stays gated until context is confirmed).
export function hasStaleContextRecheck(source: string | Adapter, registry: Registry = bundledRegistry): boolean {
  const adapter = typeof source === 'string' ? registry.adapters.find(entry => entry.id === source) : source;
  if (!adapter || adapter.trialOnly) return false;
  const records = registry.modelFamilies ?? bundledModels;
  return selectableModels(adapter).some(model => {
    const reading = servedContextReading(adapter.id, model);
    return reading?.stale === true && gradeModel(model, records, MIN_SERVED_CONTEXT).grade === 'admitted';
  });
}
// The adapter's routable models: benchmark-admitted ones first, then trial ones.
// Rejected models never route. Inside an automatic dispatch (`dispatchGate`),
// vanilla mode offers only `admitted` models; experimental mode offers both
// `admitted` and `trial` models and lets `pickOrder` reorder mixed pools so
// experimental models receive real traffic.
export function admittedModels(source: string | Adapter, registry: Registry = bundledRegistry): string[] {
  const graded = modelGrades(source, registry);
  const gate = dispatchGate.getStore();
  if (gate) {
    const eligible = [
      ...graded.filter(entry => entry.verdict.grade === 'admitted'),
      ...(gate.allowExperimental ? graded.filter(entry => entry.verdict.grade === 'trial') : [])
    ].map(entry => entry.model);
    return gate.pickOrder && eligible.length > 1 ? gate.pickOrder(eligible) : eligible;
  }
  return [...graded.filter(entry => entry.verdict.grade === 'admitted'), ...graded.filter(entry => entry.verdict.grade === 'trial')].map(entry => entry.model);
}
// The aliases released clients (v7 and earlier feeds) already gave full weight
// before the model gate. Their feeds keep these and add only models the gate
// admits; any other model, including a newly recorded unscored one, stays out.
export const RELEASED_ALIASES: ReadonlySet<string> = new Set([
  'deepseek-v4.1-flash-free', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash:free', 'deepseek-ai/DeepSeek-V4.1-Flash', 'deepseek-ai/deepseek-v4.1-flash',
  'deepseek-flash-starter', 'deepseek-v4-1-flash-economy-free', 'DeepSeek-V4.1-Flash-1017-Free', 'darus/deepseek-v4.1-flash-1017-FREE',
  'gtw/deepseek-v4.1-flash-1017-FREE', 'particle-ai/particle-1:free', 'zai-glm-5-3-flash-vibe-free', 'community/morriszdweck/glm-5.3-flash-free',
  'z-ai/glm-5.3-flash:free', 'qwen/qwen4-max:free', 'stepfun/step-3.7-flash:free', 'big-pickle'
]);
// Released clients give every listed alias full weight. Their projection lists
// RELEASED_ALIASES and models the gate admits (record aliases and provider
// spellings), leaves every other model out of adapter pools, and drops an
// adapter left with no model.
export function releasedModelFeed(registry: Registry): Registry {
  const records = registry.modelFamilies ?? bundledModels;
  const releasable = (model: string) => !benchmarkRejects(model, records)
    && (RELEASED_ALIASES.has(model) || gradeModel(model, records).grade === 'admitted');
  const families = records.map(({ family, aliases }) => ({ family, aliases: aliases.filter(releasable) }));
  const listed = new Set(families.flatMap(record => record.aliases));
  for (const model of new Set(registry.adapters.flatMap(adapterModels))) {
    if (listed.has(model) || !releasable(model)) continue;
    const matched = findModelRecord(model, records);
    const target = matched && families.find(record => record.family === matched.family);
    if (target) target.aliases.push(model); else families.push({ family: model, aliases: [model] });
    listed.add(model);
  }
  const adapters = registry.adapters.flatMap(adapter => {
    if (adapter.trialOnly) return [];
    const models = adapterModels(adapter).filter(model => listed.has(model));
    if (!models.length) return [];
    if (adapter.models) return [{ ...adapter, models, ...(adapter.model !== undefined ? { model: models.includes(adapter.model) ? adapter.model : models[0]! } : {}) }];
    return [adapter];
  });
  return { ...registry, modelFamilies: families.filter(record => record.aliases.length), adapters };
}
export const STATUSES = ['active', 'expiring', 'inactive'] as const;
export const ADAPTER_FIELDS = ['id', 'kind', 'tier', 'weight', 'modalities', 'install', 'signup', 'model', 'models', 'trialOnly', 'status', 'expires', 'hints', 'declarative', 'declarativeApp'] as const;
export const DECLARATIVE_FIELDS = [
  'baseUrl', 'apiPath', 'modelsEndpoint', 'zeroPriceCheck', 'stream', 'disclosure', 'policyVersion', 'policyUrl', 'name',
  'minContextLength', 'account', 'catalog', 'dailyQuotaError', 'publicContextOnly', 'directKeyPrefix',
  'setupInstructions', 'setupKeyName', 'reuseAccountKey', 'requirePrimaryHost', 'vaultHosts', 'legacyCredential', 'vaultService',
  'streamFallback', 'relaxedStreamFinish', 'strictJsonFinish', 'timeoutMs', 'dailyQuota', 'preflightCacheMs', 'streamTiming',
  'maxRequestBytes', 'verifyToolSchema', 'verifyTokenUsage', 'rejectResponseHeaders', 'implicitConsent', 'compatibleApi', 'quotaPolicy', 'freeOfferGate', 'anonymousGateway', 'reasoning'
] as const;
export const DECLARATIVE_APP_FIELDS = ['execution', 'installer', 'auth', 'transport', 'mcpToolProxy', 'seedFiles', 'env', 'disclosure', 'policyVersion', 'policyUrl', 'name', 'timeoutMs'] as const;
export const CANDIDATE_FIELDS = ['id', 'signup', 'hints', 'name', 'models', 'docs', 'notes', 'blockedGate'] as const;
export const TIER_TOTALS = { stable: 0.8, experimental: 0.2 } as const;
export const installers: Readonly<Record<string, string>> = { opencode: 'npm:opencode-ai', kilo: 'builtin:kilo', nvidia: 'builtin:nvidia', zro: 'builtin:zro', tokenharbor: 'builtin:tokenharbor', runcrate: 'builtin:runcrate', apinex: 'builtin:apinex', 'mistral-vibe': 'builtin:mistral-vibe', livekit: 'builtin:livekit', pollinations: 'builtin:pollinations', beatapi: 'builtin:beatapi', perch: 'builtin:perch', nous: 'builtin:nous', kenari: 'builtin:kenari', numes: 'builtin:numes', goedel: 'builtin:goedel', crowllm: 'builtin:crowllm', fikra: 'builtin:fikra', openference: 'builtin:openference', darus: 'builtin:darus', 'aperture-ai': 'builtin:aperture-ai', 'reflection-beam': 'builtin:reflection-beam', 'antseed-vikey': 'builtin:antseed-vikey', millionseek: 'builtin:millionseek', freepi: 'builtin:freepi', ifm: 'builtin:ifm', cloudflare: 'builtin:cloudflare', gemini: 'builtin:gemini' };
export const knownAdapters = new Set(Object.keys(installers));
// The v1 wire format keeps these descriptors for installed clients. Current
// clients resolve them using the validated declarativeMigrations map.
const originalMigrations = new Set(['kenari', 'goedel', 'aperture-ai', 'openference', 'darus', 'millionseek']);
const currentMigrations = new Set(['zro', 'tokenharbor', 'runcrate', 'cloudflare', 'fikra', 'reflection-beam']);
export const migratedAdapters = new Set([...originalMigrations, ...currentMigrations]);
// Ship app transitions in the client. Published legacy registries retain the
// original installer so older daemons can continue to read the feed.
const shippedApps: Readonly<Record<string, DeclarativeAppConfig>> = {
  opencode: {
    name: 'OpenCode free model pool',
    execution: 'inference',
    installer: { type: 'npm', package: 'opencode-ai', bin: 'opencode', version: '1.19.6', allowPostinstall: true },
    auth: { type: 'none' },
    transport: {
      type: 'acp', args: ['acp'], modelProvider: 'opencode',
    },
    mcpToolProxy: 'acp-http',
    disclosure: 'DeepSeek and GLM free routes have zero-retention and no-training policies. The pool also includes Big Pickle, whose collected data may be used for model improvement.',
    policyVersion: '2026-11-15',
    policyUrl: 'https://opencode.ai/docs/console/models/#privacy',
  },
};
export const hasShippedAppMigration = (id: string) => Object.hasOwn(shippedApps, id);
// Shipped adapters with kind "model"; the other shipped adapters are agents.
export const modelAdapters = new Set(['kilo', 'nvidia', 'zro', 'tokenharbor', 'runcrate', 'apinex', 'livekit', 'pollinations', 'beatapi', 'nous', 'kenari', 'numes', 'goedel', 'crowllm', 'fikra', 'openference', 'darus', 'aperture-ai', 'reflection-beam', 'antseed-vikey', 'millionseek', 'freepi', 'ifm', 'cloudflare', 'gemini']);
// Only the compatibility publishers use the capabilities of released validators.
const legacyImageAdapters = new Set<string>(['kilo']);
const v4ImageAdapters = new Set<string>(['kilo', 'tokenharbor', 'runcrate', 'cloudflare']);
const postV4Adapters = new Set<string>(['gemini']);
const postLegacyAdapters = new Set<string>(['cloudflare', ...postV4Adapters]);
// Shipped adapters whose code serves exactly one model.
export const pinnedModels: Readonly<Record<string, string>> = { 'aperture-ai': 'baidu/ernie-5.5-flash-preview:free', darus: 'darus/deepseek-v4.1-flash-1017-FREE', fikra: 'deepseek-v4-1-flash-economy-free', openference: 'DeepSeek-V4.1-Flash-1017-Free', crowllm: 'glm-5.3-flash:free', 'reflection-beam': 'reflection/beam-free', millionseek: 'deepseek-v4.1-flash-free', freepi: 'deepseek-v4.1-flash', ifm: 'IFM/K2-Horizon-375B-A23B', cloudflare: '@cf/google/gemma-4-26b-a4b-it', gemini: 'gemini-3.5-flash-lite', 'antseed-vikey': 'deepseek/deepseek-v4.1-flash-free', goedel: 'deepseek/deepseek-v4.1-flash', nous: 'qwen/qwen4-max:free' };
// Trusted signup URLs and expiry ceilings baked into the client for retired migrated adapters
// so an older compatibility feed cannot redirect signup or extend an ended offer.
const retiredMigrationDefaults: Readonly<Record<string, { signup?: string; expires?: string }>> = {
  goedel: { signup: 'https://inference.goedelmachines.com/keys', expires: '2026-11-30' },
  fikra: { signup: 'https://fikraapi.co.ke/account/signup', expires: '2026-11-24' }
};
// Explicit fallback descriptors do not enroll sources in the bundled registry.
export const localOptInAdapters: readonly Adapter[] = [
  { id: 'crowllm', kind: 'model', tier: 'experimental', weight: 0.005, modalities: ['text'], install: 'builtin:crowllm', model: 'glm-5.3-flash:free' },
  { id: 'antseed-vikey', kind: 'model', tier: 'experimental', weight: 0.005, modalities: ['text'], install: 'builtin:antseed-vikey' },
  // Unverified price, terms and quality: the same low weight as the other opt-ins, and only by explicit selection.
  { id: 'ifm', kind: 'model', tier: 'experimental', weight: 0.005, modalities: ['text'], install: 'builtin:ifm', model: 'IFM/K2-Horizon-375B-A23B' },
];
export const localOptInAdapterIds = new Set(localOptInAdapters.map(adapter => adapter.id));
// Keep retired IDs as tombstones for saved selections and explicit requests.
// Clixad's installer/source are removed; its ID must not become an automatic
// fallback alias or send an old setup request through legacy provisioning.
export const disabledAdapters = new Set(['apinex', 'clixad']);
// Removed adapter IDs stay out of knownAdapters, disabledAdapters, and /v1/status,
// while remaining filtered from saved GRUNT_SOURCES lists and rejected if named as a model.
export const removedAdapters = new Set(['freebuff']);
const record = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonBlank = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const RESERVED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain', '.lan', '.arpa'];
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
export const SQUIRE_EGRESS_HOST = 'trusty-squire-api.fly.dev';
export const SQUIRE_EGRESS_ORIGIN = `https://${SQUIRE_EGRESS_HOST}`;
const STRICT_SQUIRE_EGRESS_PATH = /^\/v1\/egress\/g_[A-Za-z0-9_-]{16,64}\/?$/;
const COMPAT_SQUIRE_EGRESS_PATH = /^\/v1\/egress\/g_[A-Za-z0-9_-]+\/?$/;
const DISALLOWED_API_HOSTS = new Set(['localhost', SQUIRE_EGRESS_HOST]);

export function isSquireEgressEndpoint(url: URL, strictLength = false): boolean {
  if (url.origin !== SQUIRE_EGRESS_ORIGIN || url.username || url.password || url.search || url.hash) return false;
  return (strictLength ? STRICT_SQUIRE_EGRESS_PATH : COMPAT_SQUIRE_EGRESS_PATH).test(url.pathname);
}

export function isPublicDnsHostname(hostname: string): boolean {
  if (typeof hostname !== 'string') return false;
  const host = hostname.toLowerCase();
  if (!host || host.length > 253 || host.endsWith('.') || host.startsWith('[') || host.includes(':')) return false;
  if (ipaddr.isValid(host)) return false;
  if (DISALLOWED_API_HOSTS.has(host) || RESERVED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  return labels.every(label => DNS_LABEL.test(label)) && PUBLIC_TLD.test(labels.at(-1)!);
}

export function safePublicHttpsOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || CONTROL_CHARS.test(value) || value.includes('\\')) return undefined;
  if (value.includes('?') || value.includes('#') || value.includes('@')) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return undefined;
  if (url.pathname !== '/') return undefined;
  if (value.slice('https://'.length).includes(':')) return undefined;
  if (!isPublicDnsHostname(url.hostname)) return undefined;
  return url.origin;
}

export function safePublicHttpsUrl(value: unknown): boolean {
  if (typeof value !== 'string' || !value || CONTROL_CHARS.test(value) || value.includes('\\')) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  return isPublicDnsHostname(url.hostname);
}

export function safeApiPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > API_PATH_MAX) return false;
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(value) || value.includes('//')) return false;
  return !value.split('/').some(segment => segment === '.' || segment === '..');
}

export function isDeclarativeAdapter(adapter: Pick<Adapter, 'install' | 'declarative'> | undefined): adapter is DeclarativeAdapter {
  return adapter?.install === DECLARATIVE_OPENAI_INSTALL && adapter.declarative !== undefined;
}

export function isDeclarativeAppAdapter(adapter: Pick<Adapter, 'install' | 'declarativeApp'> | undefined): adapter is DeclarativeAppAdapter {
  return adapter?.install === DECLARATIVE_APP_INSTALL && adapter.declarativeApp !== undefined;
}

export function isSupportedAdapter(adapter: Adapter): boolean {
  return !disabledAdapters.has(adapter.id) && (knownAdapters.has(adapter.id) || isDeclarativeAdapter(adapter) || isDeclarativeAppAdapter(adapter));
}

export function isSupportedRuntimeAdapter(id: string, registry: Registry = bundledRegistry): boolean {
  return !disabledAdapters.has(id)
    && (knownAdapters.has(id) || localOptInAdapterIds.has(id) || registry.adapters.some(adapter => adapter.id === id && isSupportedAdapter(adapter)));
}

const REGEX_MAX = 256;
const SAFE_BIN_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){0,4}$/;
const SAFE_PACKAGE_PATTERN = /^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]{0,127}$/i;
const SAFE_VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;
const SAFE_ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const FORBIDDEN_ENV_KEY_PATTERN = /^(?:PATH|HOME|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_|NODE_OPTIONS|NODE_PATH|SHELL|BASH_ENV|ENV|ZDOTDIR|GRUNT_|OPENAI_BASE_URL|ANTHROPIC_BASE_URL|XDG_)/i;
const SAFE_DOT_PATH_PATTERN = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+){0,7}$/;
const SAFE_REL_FILE_PATTERN = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]{1,160}$/;
// Reject nested quantifiers such as (a+)+, (a*)*, (.+){2,} that can cause catastrophic backtracking.
const NESTED_QUANTIFIER_PATTERN = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

export function safeRegexPattern(value: unknown): value is string {
  if (typeof value !== 'string' || !value.length || value.length > REGEX_MAX || CONTROL_CHARS.test(value)) return false;
  if (NESTED_QUANTIFIER_PATTERN.test(value)) return false;
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

function safeArgList(value: unknown, maxItems = 32, maxLength = 256): value is string[] {
  return Array.isArray(value) && value.length <= maxItems
    && value.every(item => typeof item === 'string' && item.length <= maxLength && !CONTROL_CHARS.test(item));
}

function safeAppTransportArgs(value: unknown): value is string[] {
  return safeArgList(value) && value.every(arg => !/[;&|$`<>]/.test(arg));
}

function safeBinPath(value: unknown): value is string {
  return typeof value === 'string' && SAFE_BIN_PATTERN.test(value) && !value.split('/').some(segment => segment === '.' || segment === '..');
}

// A relative path whose directory segments may each be the wildcard `*`.
export function safePersistedOutputPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const segments = value.split('/');
  if (segments.at(-1) === '*') return false;
  return safeRelFilePath(segments.map(segment => segment === '*' ? 'x' : segment).join('/'));
}

export function safeRelFilePath(value: unknown): value is string {
  if (typeof value !== 'string' || !SAFE_REL_FILE_PATTERN.test(value) || value.endsWith('/') || value.includes('//')) return false;
  return !value.split('/').some(segment => segment === '' || segment === '.' || segment === '..');
}

const httpsUrl = (value: unknown) => {
  if (typeof value !== 'string') return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
};
const hintsValid = (value: unknown) => typeof value === 'string' && !!value.trim() && value.length <= HINTS_MAX;
const dayValid = (value: unknown) => typeof value === 'string' && DAY_PATTERN.test(value) && Number.isFinite(Date.parse(value));
const exactDayValid = (value: string) => DAY_PATTERN.test(value)
  && Number.isFinite(Date.parse(`${value}T00:00:00.000Z`))
  && new Date(Date.parse(`${value}T00:00:00.000Z`)).toISOString().slice(0, 10) === value;
const checkedAtValid = (value: unknown) => typeof value === 'string' && (
  exactDayValid(value)
  || PUBLISHED_PATTERN.test(value) && Number.isFinite(Date.parse(value)) && exactDayValid(value.slice(0, 10))
);
// Fixed rule text for each field, shared by the write errors and the published instructions.
export const DECLARATIVE_RULES = {
  baseUrl: 'must be a public https origin without path, port, credentials, query, fragment, IP literal, or private/local host',
  apiPath: `must be a normalized URL path starting with / of at most ${API_PATH_MAX} safe characters`,
  modelsEndpoint: `must be a normalized URL path starting with / of at most ${API_PATH_MAX} safe characters; required when zeroPriceCheck is models_catalog`,
  zeroPriceCheck: `must be one of ${DECLARATIVE_ZERO_PRICE_CHECKS.join(', ')}`,
  stream: 'must be a boolean when provided',
  disclosure: `must be non-blank text of at most ${DISCLOSURE_MAX} characters without control characters`,
  policyVersion: `must match ${POLICY_VERSION_PATTERN}`,
  policyUrl: 'must be a public https URL without credentials, IP literal, or private/local host',
  name: `must be non-blank text of at most ${NAME_MAX} characters without control characters`,
  minContextLength: `must be a safe integer from 1 to ${MIN_CONTEXT_LENGTH_MAX}`,
  account: 'must be a safe GET endpoint with optional metadata checks',
  catalog: 'must contain bounded metadata checks when checking models_catalog',
  dailyQuotaError: 'must be a safe provider error code',
  publicContextOnly: 'must be a boolean when provided',
  directKeyPrefix: 'must be a safe, nonempty API key prefix',
  setupInstructions: 'must be bounded signup instructions',
  setupKeyName: 'must be a bounded key name',
  reuseAccountKey: 'must be a boolean when provided',
  requirePrimaryHost: 'must be a boolean when provided',
  vaultHosts: 'must list exact public DNS hosts or public-domain wildcard entries',
  legacyCredential: 'must contain a safe service and label',
  streamFallback: 'must be a boolean when provided',
  relaxedStreamFinish: 'must be a boolean when provided',
  strictJsonFinish: 'must be a boolean when provided',
  timeoutMs: 'must be a safe integer from 1000 to 300000',
  dailyQuota: 'must use bounded paths for the daily token allowance and reset',
  preflightCacheMs: 'must be a safe integer from 1 to 60000',
  streamTiming: 'must contain bounded first-output, idle, and slow upstream delays',
  maxRequestBytes: 'must be a safe integer from 1024 to 4194304',
  verifyToolSchema: 'must be a boolean when provided',
  verifyTokenUsage: 'must be a boolean when provided',
  rejectResponseHeaders: 'must list lowercase HTTP response headers',
  vaultService: 'must contain a safe vault service name',
  implicitConsent: 'must be a boolean when provided',
  compatibleApi: 'must describe the verified OpenAI-compatible transport and access settings',
  quotaPolicy: 'must describe a bounded quota schedule and link to its documentation',
  freeOfferGate: 'must describe a public HTTPS status endpoint and bounded allowance checks',
  anonymousGateway: 'must name a supported anonymous gateway transport',
  reasoning: 'must contain optional boolean history and param in reasoning_effort, thinking, or reasoning'
} as const satisfies Record<typeof DECLARATIVE_FIELDS[number], string>;
export const ADAPTER_RULES = {
  id: `must match ${ID_PATTERN}`,
  kind: `must be one of ${KINDS.join(', ')}; a shipped adapter keeps its shipped kind and a declarative adapter must be model`,
  tier: `must be one of ${TIERS.join(', ')}`,
  weight: 'must be a number greater than 0 and at most 1',
  modalities: `must be a non-empty list of distinct values from ${MODALITIES.join(', ')}; a shipped adapter must include text, and a declarative adapter must be text only`,
  install: `must be the shipped installer for a shipped adapter id, ${DECLARATIVE_OPENAI_INSTALL}, ${DECLARATIVE_APP_INSTALL}, another declarative:<type>, or npm:<package>`,
  signup: 'must be an https URL without credentials; required and public DNS only for a declarative adapter',
  model: `must be a non-blank string of at most ${MODEL_MAX} characters that the model gate does not reject; required for a declarative adapter; a single-model shipped adapter keeps its shipped model`,
  models: `must list 1 to ${MODELS_MAX} distinct models that the model gate does not reject`,
  trialOnly: 'must be true on an experimental adapter when provided',
  status: `must be one of ${STATUSES.join(', ')}`,
  expires: 'must be a YYYY-MM-DD day; required for a declarative adapter',
  hints: `must be non-blank text of at most ${HINTS_MAX} characters; required for a declarative adapter`,
  declarative: `required JSON object when install is ${DECLARATIVE_OPENAI_INSTALL}, forbidden otherwise`,
  declarativeApp: `required JSON object when install is ${DECLARATIVE_APP_INSTALL}, forbidden otherwise`
} as const satisfies Record<typeof ADAPTER_FIELDS[number], string>;
export const CANDIDATE_RULES = {
  id: ADAPTER_RULES.id,
  signup: ADAPTER_RULES.signup,
  hints: ADAPTER_RULES.hints,
  name: `must be non-blank text of at most ${NAME_MAX} characters`,
  models: `must be 1 to ${MODELS_MAX} distinct non-blank strings`,
  docs: 'must be an https URL without credentials',
  notes: `must be text of at most ${NOTES_MAX} characters`,
  blockedGate: `must specify reason in ${CANDIDATE_BLOCKED_GATE_REASONS.join(', ')} (never captcha), a valid checkedAt date, and optional notes of at most ${NOTES_MAX} characters`
} as const satisfies Record<typeof CANDIDATE_FIELDS[number], string>;
const HEADER_PATTERN = /^[a-z0-9-]{1,80}$/;
const VAULT_SERVICE_PATTERN = /^[a-z0-9][a-z0-9 -]{0,63}$/;
const boundedInteger = (value: unknown, min: number, max: number) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

function metadataCheckValid(value: unknown, account = false): boolean {
  const check = record(value);
  if (!check) return false;
  const map = (input: unknown, key: RegExp, valueValid: (value: unknown) => boolean) => {
    const entries = record(input);
    return !!entries && Object.keys(entries).length <= 16
      && Object.entries(entries).every(([field, fieldValue]) => key.test(field) && valueValid(fieldValue));
  };
  const scalar = (input: unknown) => input === null || typeof input === 'boolean'
    || typeof input === 'number' && Number.isFinite(input)
    || typeof input === 'string' && input.length <= 256 && !CONTROL_CHARS.test(input);
  const paths = (input: unknown) => Array.isArray(input) && input.length <= 16
    && input.every(path => typeof path === 'string' && SAFE_DOT_PATH_PATTERN.test(path));
  const text = (value: unknown) => typeof value === 'string' && scalar(value);
  const freshness = record(check.freshness);
  return Object.keys(check).every(key => ['equals', 'equalsIfPresent', 'includes', 'includesIfPresent', 'zero', 'headers', 'minInteger', 'freshness'].includes(key)
    || account && ['path', 'availabilityOnly', 'maxBytes'].includes(key))
    && (!account || safeApiPath(check.path) && (check.availabilityOnly === undefined || typeof check.availabilityOnly === 'boolean')
      && (check.maxBytes === undefined || typeof check.maxBytes === 'number' && Number.isSafeInteger(check.maxBytes) && check.maxBytes >= 1024 && check.maxBytes <= 2 * 1024 * 1024))
    && (check.equals === undefined || map(check.equals, SAFE_DOT_PATH_PATTERN, scalar))
    && (check.equalsIfPresent === undefined || map(check.equalsIfPresent, SAFE_DOT_PATH_PATTERN, scalar))
    && (check.includes === undefined || map(check.includes, SAFE_DOT_PATH_PATTERN, text))
    && (check.includesIfPresent === undefined || map(check.includesIfPresent, SAFE_DOT_PATH_PATTERN, text))
    && (check.zero === undefined || paths(check.zero))
    && (check.headers === undefined || map(check.headers, HEADER_PATTERN, value => value === null || typeof value === 'string' && scalar(value)))
    && (check.minInteger === undefined || map(check.minInteger, SAFE_DOT_PATH_PATTERN, value => boundedInteger(value, 0, Number.MAX_SAFE_INTEGER)))
    && (check.freshness === undefined || !!freshness && Object.keys(freshness).length === 2
      && typeof freshness.path === 'string' && SAFE_DOT_PATH_PATTERN.test(freshness.path) && boundedInteger(freshness.maxAgeMs, 1, 60000));
}

function dailyQuotaValid(value: unknown): boolean {
  const quota = record(value);
  if (!quota || !['account', 'modelsHeaders'].includes(String(quota.from))) return false;
  const fields = ['limit', 'used', 'remaining', 'reset'];
  const pattern = quota.from === 'account' ? SAFE_DOT_PATH_PATTERN : HEADER_PATTERN;
  return Object.keys(quota).every(key => [...fields, 'tokens', 'from', 'boundedRequest'].includes(key))
    && fields.every(key => typeof quota[key] === 'string' && pattern.test(quota[key]))
    && boundedInteger(quota.tokens, 1, Number.MAX_SAFE_INTEGER)
    && (quota.boundedRequest === undefined || quota.from === 'account' && typeof quota.boundedRequest === 'boolean');
}

function streamTimingValid(value: unknown): boolean {
  const timing = record(value), slow = record(timing?.slowUpstream);
  return !!timing && !!slow && Object.keys(timing).length === 3 && Object.keys(slow).length === 2
    && boundedInteger(timing.firstOutputMs, 1000, 180000) && boundedInteger(timing.idleMs, 1000, 180000)
    && boundedInteger(slow.baseSeconds, 1, 7200) && boundedInteger(slow.maxSeconds, Number(slow.baseSeconds), 86400);
}

function freeOfferGateValid(value: unknown): boolean {
  const gate = record(value);
  const path = (value: unknown) => typeof value === 'string' && SAFE_DOT_PATH_PATTERN.test(value);
  return !!gate && Object.keys(gate).length === 7 && safePublicHttpsUrl(gate.url)
    && [gate.active, gate.model, gate.checkedAt, gate.expiresAt].every(path) && boundedInteger(gate.maxAgeMs, 1, 60000)
    && Array.isArray(gate.budgets) && gate.budgets.length > 0 && gate.budgets.length <= 4 && gate.budgets.every(value => {
      const budget = record(value);
      return !!budget && Object.keys(budget).every(key => ['used', 'cap', 'integer'].includes(key))
        && path(budget.used) && path(budget.cap) && (budget.integer === undefined || typeof budget.integer === 'boolean');
    });
}

function servedModelAliasesValid(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 64
    && value.every(alias => typeof alias === 'string' && alias.length <= MODEL_MAX && /^[a-z0-9][a-z0-9._:/-]*$/u.test(alias))
    && new Set(value).size === value.length;
}

function compatibleApiValid(value: unknown): boolean {
  const config = record(value);
  if (!config) return false;
  const fields = ['preserveFinish', 'reportStream', 'liveHealthProbe', 'noConsent'];
  const keys = [...fields, 'modelAttestation', 'servedModelAliases', 'catalogAvailabilityPath', 'receipt', 'billingChecks', 'allowance', 'accountPath', 'dailyAllocationError', 'setup'];
  const name = (value: unknown) => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(value);
  const names = (value: unknown, max: number) => Array.isArray(value) && value.length > 0
    && value.length <= max && value.every(name) && new Set(value).size === value.length;
  const receipt = record(config.receipt);
  const allowance = record(config.allowance);
  const account = record(config.accountPath);
  const setup = record(config.setup);
  return Object.keys(config).every(key => keys.includes(key))
    && fields.every(key => config[key] === undefined || typeof config[key] === 'boolean')
    && (config.modelAttestation === undefined || config.modelAttestation === 'deepseek-v4.1')
    && (config.servedModelAliases === undefined || config.modelAttestation === undefined && servedModelAliasesValid(config.servedModelAliases))
    && (config.catalogAvailabilityPath === undefined || safeApiPath(config.catalogAvailabilityPath))
    && (config.receipt === undefined || !!receipt && Object.keys(receipt).every(key => ['requiredTrue', 'allowPreviousCredential'].includes(key))
      && names(receipt.requiredTrue, 8) && (receipt.allowPreviousCredential === undefined || typeof receipt.allowPreviousCredential === 'boolean'))
    && (config.billingChecks === undefined || !!receipt && safeApiPath(config.catalogAvailabilityPath)
      && Array.isArray(config.billingChecks) && config.billingChecks.length > 0 && config.billingChecks.length <= 8
      && config.billingChecks.every(value => {
        const check = record(value);
        return check && Object.keys(check).every(key => ['path', 'unwrapData', 'equals', 'zeroIfPresent', 'requireOne', 'emptyArrayAt'].includes(key))
          && safeApiPath(check.path) && (check.unwrapData === undefined || typeof check.unwrapData === 'boolean')
          && (check.equals === undefined || metadataCheckValid({ equals: check.equals }))
          && (check.zeroIfPresent === undefined || names(check.zeroIfPresent, 12))
          && (check.requireOne === undefined || names(check.requireOne, 12))
          && (check.emptyArrayAt === undefined || Array.isArray(check.emptyArrayAt) && check.emptyArrayAt.length > 0
            && check.emptyArrayAt.length <= 8 && check.emptyArrayAt.every(key => key === '' || name(key)))
          && Boolean(check.equals || check.zeroIfPresent || check.emptyArrayAt);
      }))
    && (config.allowance === undefined || !!allowance && Object.keys(allowance).length === 6 && safeApiPath(allowance.path)
      && [allowance.enabled, allowance.exhausted, allowance.start].every(name) && names(allowance.reset, 4)
      && boundedInteger(allowance.staleSeconds, 1, 60))
    && (config.accountPath === undefined || !!account && Object.keys(account).length === 7 && name(account.field)
      && [account.prefix, account.suffix, account.discoveryPath, account.catalogPath].every(safeApiPath)
      && name(account.catalogQuery) && typeof account.catalogSearch === 'string' && /^[a-z0-9-]{1,100}$/.test(account.catalogSearch))
    && (config.dailyAllocationError === undefined || boundedInteger(config.dailyAllocationError, 1, Number.MAX_SAFE_INTEGER))
    && (config.setup === undefined || !!setup && Object.keys(setup).every(key => ['label', 'hosts', 'oauth', 'keyName'].includes(key))
      && typeof setup.label === 'string' && VAULT_SERVICE_PATTERN.test(setup.label)
      && Array.isArray(setup.hosts) && setup.hosts.length > 0 && setup.hosts.length <= 4 && setup.hosts.every(host => typeof host === 'string' && isPublicDnsHostname(host))
      && (setup.oauth === undefined || setup.oauth === 'github' || setup.oauth === 'google')
      && (setup.keyName === undefined || setup.keyName === 'utc-minute'))
    && !(config.receipt && config.accountPath);
}

export function declarativeErrors(value: unknown): RegistryError[] {
  const d = record(value);
  if (!d) return [{ field: 'declarative', rule: ADAPTER_RULES.declarative }];
  const errors: RegistryError[] = [];
  const check = (ok: unknown, field: keyof typeof DECLARATIVE_RULES) => {
    if (!ok) errors.push({ field: `declarative.${field}`, rule: DECLARATIVE_RULES[field] });
  };
  for (const key of Object.keys(d)) {
    if (!DECLARATIVE_FIELDS.includes(key as never)) errors.push({ field: `declarative.${key}`, rule: 'is not a declarative field' });
  }
  check(safePublicHttpsOrigin(d.baseUrl) !== undefined, 'baseUrl');
  check(safeApiPath(d.apiPath), 'apiPath');
  const zeroPriceValid = DECLARATIVE_ZERO_PRICE_CHECKS.includes(d.zeroPriceCheck as never);
  check(zeroPriceValid, 'zeroPriceCheck');
  check(d.zeroPriceCheck === 'models_catalog' ? safeApiPath(d.modelsEndpoint) : d.modelsEndpoint === undefined || safeApiPath(d.modelsEndpoint), 'modelsEndpoint');
  check(d.stream === undefined || typeof d.stream === 'boolean', 'stream');
  check(nonBlank(d.disclosure) && d.disclosure.length <= DISCLOSURE_MAX && !TEXT_CONTROL_CHARS.test(d.disclosure), 'disclosure');
  check(typeof d.policyVersion === 'string' && POLICY_VERSION_PATTERN.test(d.policyVersion), 'policyVersion');
  check(safePublicHttpsUrl(d.policyUrl), 'policyUrl');
  check(d.name === undefined || nonBlank(d.name) && d.name.length <= NAME_MAX && !CONTROL_CHARS.test(d.name), 'name');
  check(d.minContextLength === undefined || typeof d.minContextLength === 'number' && Number.isSafeInteger(d.minContextLength) && d.minContextLength >= 1 && d.minContextLength <= MIN_CONTEXT_LENGTH_MAX, 'minContextLength');
  check(d.account === undefined || metadataCheckValid(d.account, true), 'account');
  check(d.catalog === undefined || d.zeroPriceCheck === 'models_catalog' && metadataCheckValid(d.catalog), 'catalog');
  for (const field of ['publicContextOnly', 'requirePrimaryHost', 'reuseAccountKey', 'streamFallback', 'relaxedStreamFinish', 'strictJsonFinish', 'verifyToolSchema', 'verifyTokenUsage', 'implicitConsent'] as const) {
    check(d[field] === undefined || typeof d[field] === 'boolean', field);
  }
  for (const field of ['dailyQuotaError', 'directKeyPrefix'] as const) {
    check(d[field] === undefined || typeof d[field] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(d[field]), field);
  }
  check(d.setupInstructions === undefined || hintsValid(d.setupInstructions), 'setupInstructions');
  check(d.setupKeyName === undefined || nonBlank(d.setupKeyName) && d.setupKeyName.length <= NAME_MAX && !CONTROL_CHARS.test(d.setupKeyName), 'setupKeyName');
  check(d.vaultHosts === undefined || Array.isArray(d.vaultHosts) && d.vaultHosts.length <= 16
    && d.vaultHosts.every(host => typeof host === 'string' && isPublicDnsHostname(host.replace(/^\*\./, ''))), 'vaultHosts');
  const legacy = record(d.legacyCredential);
  check(d.legacyCredential === undefined || legacy && Object.keys(legacy).length === 2
    && typeof legacy.service === 'string' && VAULT_SERVICE_PATTERN.test(legacy.service)
    && nonBlank(legacy.label) && legacy.label.length <= NAME_MAX && !CONTROL_CHARS.test(legacy.label), 'legacyCredential');
  check(d.timeoutMs === undefined || boundedInteger(d.timeoutMs, 1000, 300000), 'timeoutMs');
  check(d.dailyQuota === undefined || d.account !== undefined && record(d.account)?.availabilityOnly !== true
    && d.catalog !== undefined && dailyQuotaValid(d.dailyQuota), 'dailyQuota');
  check(d.preflightCacheMs === undefined || d.dailyQuota !== undefined && boundedInteger(d.preflightCacheMs, 1, 60000), 'preflightCacheMs');
  check(d.streamTiming === undefined || d.stream === true && streamTimingValid(d.streamTiming), 'streamTiming');
  check(d.maxRequestBytes === undefined || boundedInteger(d.maxRequestBytes, 1024, 4 * 1024 * 1024), 'maxRequestBytes');
  check(d.rejectResponseHeaders === undefined || Array.isArray(d.rejectResponseHeaders) && d.rejectResponseHeaders.length <= 16
    && d.rejectResponseHeaders.every(header => typeof header === 'string' && HEADER_PATTERN.test(header)), 'rejectResponseHeaders');
  check(d.vaultService === undefined || typeof d.vaultService === 'string' && VAULT_SERVICE_PATTERN.test(d.vaultService), 'vaultService');
  check(d.compatibleApi === undefined || d.zeroPriceCheck === 'none' && compatibleApiValid(d.compatibleApi), 'compatibleApi');
  check(d.quotaPolicy === undefined || isQuotaPolicy(d.quotaPolicy) && safePublicHttpsUrl(d.quotaPolicy.documentation), 'quotaPolicy');
  check(d.freeOfferGate === undefined || d.zeroPriceCheck === 'models_catalog' && freeOfferGateValid(d.freeOfferGate), 'freeOfferGate');
  check(d.freeOfferGate !== undefined || record(d.catalog)?.equalsIfPresent === undefined, 'catalog');
  check(record(d.account)?.equalsIfPresent === undefined, 'account');
  check(d.anonymousGateway === undefined || d.anonymousGateway === 'kilo' && d.zeroPriceCheck === 'models_catalog'
    && d.compatibleApi === undefined && d.freeOfferGate === undefined, 'anonymousGateway');
  const reasoning = record(d.reasoning);
  check(d.reasoning === undefined || !!reasoning
    && Object.keys(reasoning).every(key => key === 'history' || key === 'param')
    && (reasoning.history === undefined || typeof reasoning.history === 'boolean')
    && (reasoning.param === undefined || DECLARATIVE_REASONING_PARAMS.includes(reasoning.param as never)), 'reasoning');
  return errors;
}
export function declarativeAppErrors(value: unknown, id?: string): RegistryError[] {
  const d = record(value);
  if (!d) return [{ field: 'declarativeApp', rule: ADAPTER_RULES.declarativeApp }];
  const errors: RegistryError[] = [];
  const push = (field: string, rule: string) => errors.push({ field: `declarativeApp.${field}`, rule });
  for (const key of Object.keys(d)) {
    if (!DECLARATIVE_APP_FIELDS.includes(key as never)) push(key, 'is not a declarativeApp field');
  }
  if (!DECLARATIVE_APP_EXECUTIONS.includes(d.execution as never)) {
    push('execution', `must be one of ${DECLARATIVE_APP_EXECUTIONS.join(', ')}`);
  }
  const transportType = record(d.transport)?.type;
  if (d.mcpToolProxy !== undefined) {
    const proxy = record(d.mcpToolProxy);
    if (d.execution !== 'inference') push('mcpToolProxy', 'requires an inference adapter');
    else if (d.mcpToolProxy === 'copilot-http') {
      if (transportType !== 'oneshot-exec') push('mcpToolProxy', 'requires copilot-http on an inference oneshot-exec adapter');
    } else if (d.mcpToolProxy === 'acp-http') {
      if (transportType !== 'acp') push('mcpToolProxy', 'requires an inference ACP adapter');
    } else if (proxy?.type === 'hermes-profile') {
      const transport = record(d.transport);
      const installer = record(d.installer);
      if (Object.keys(proxy).length !== 1 || transportType !== 'pty-tui' || installer?.type !== 'uv'
        || installer.package !== 'hermes-agent'
        || !Array.isArray(transport?.args) || transport.args.at(-2) !== '--toolsets' || transport.args.at(-1) !== 'none') {
        push('mcpToolProxy', 'requires Hermes and terminal args ending in --toolsets none');
      }
    } else if (!proxy || proxy.type !== 'config-file' || Object.keys(proxy).some(key => key !== 'type' && key !== 'path')
      || !safeRelFilePath(proxy.path) || String(proxy.path).split('/')[0]!.toLowerCase() === DECLARATIVE_APP_PROMPT_FILE
      || (transportType !== 'oneshot-exec' && transportType !== 'pty-tui')) {
      push('mcpToolProxy', `must be copilot-http or a config-file with a safe work-directory path outside ${DECLARATIVE_APP_PROMPT_FILE} on a oneshot-exec or pty-tui adapter`);
    }
  }
  // Validate installer
  const inst = record(d.installer);
  if (!inst) {
    push('installer', 'must be a JSON object');
  } else if (inst.type === 'npm') {
    for (const key of Object.keys(inst)) if (!['type', 'package', 'bin', 'version', 'allowPostinstall'].includes(key)) push(`installer.${key}`, 'unknown installer field');
    if (typeof inst.package !== 'string' || !SAFE_PACKAGE_PATTERN.test(inst.package)) push('installer.package', 'must be a valid npm package name');
    if (!safeBinPath(inst.bin)) push('installer.bin', 'must be a safe relative binary name');
    if (inst.version !== undefined && (typeof inst.version !== 'string' || !SAFE_VERSION_PATTERN.test(inst.version))) push('installer.version', 'must be a valid package version');
    if (inst.allowPostinstall !== undefined && typeof inst.allowPostinstall !== 'boolean') push('installer.allowPostinstall', 'must be a boolean');
  } else if (inst.type === 'uv') {
    for (const key of Object.keys(inst)) if (!['type', 'package', 'bin', 'version'].includes(key)) push(`installer.${key}`, 'unknown installer field');
    if (typeof inst.package !== 'string' || !SAFE_PACKAGE_PATTERN.test(inst.package)) push('installer.package', 'must be a valid Python package name');
    if (!safeBinPath(inst.bin)) push('installer.bin', 'must be a safe relative binary name');
    if (inst.version !== undefined && (typeof inst.version !== 'string' || !SAFE_VERSION_PATTERN.test(inst.version))) push('installer.version', 'must be a valid package version');
  } else if (inst.type === 'archive') {
    for (const key of Object.keys(inst)) if (!['type', 'urls', 'bin', 'format'].includes(key)) push(`installer.${key}`, 'unknown installer field');
    const urls = record(inst.urls);
    if (!urls || !Object.keys(urls).length) {
      push('installer.urls', 'must map at least one platform to a public https URL');
    } else {
      for (const [platform, url] of Object.entries(urls)) {
        if (!DECLARATIVE_APP_PLATFORMS.includes(platform as never)) push(`installer.urls.${platform}`, 'unsupported platform');
        else if (!safePublicHttpsUrl(url)) push(`installer.urls.${platform}`, 'must be a public https URL');
      }
    }
    if (!safeBinPath(inst.bin)) push('installer.bin', 'must be a safe relative binary path');
    if (inst.format !== undefined && !['tar.gz', 'zip'].includes(String(inst.format))) push('installer.format', 'must be tar.gz or zip');
  } else {
    push('installer.type', 'must be npm, uv, or archive');
  }
  // Validate auth
  const auth = record(d.auth);
  if (!auth) {
    push('auth', 'must be a JSON object');
  } else {
    const commonAuth = ['type', 'statusArgs', 'statusMatch', 'authFile'];
    if (auth.statusArgs !== undefined && !safeArgList(auth.statusArgs, 16)) push('auth.statusArgs', 'must be a list of safe CLI arguments');
    if (auth.statusMatch !== undefined && !safeRegexPattern(auth.statusMatch)) push('auth.statusMatch', 'must be a safe regular expression');
    if (auth.authFile !== undefined && !safeRelFilePath(auth.authFile)) push('auth.authFile', 'must be a safe relative path inside app home');
    if (auth.type === 'none') {
      for (const key of Object.keys(auth)) if (!commonAuth.includes(key)) push(`auth.${key}`, 'unknown auth field');
    } else if (auth.type === 'terminal') {
      const allowed = [...commonAuth, 'command', 'steps', 'errorPattern', 'stepTimeoutMs', 'browser', 'logoutArgs'];
      for (const key of Object.keys(auth)) if (!allowed.includes(key)) push(`auth.${key}`, 'unknown auth field');
      if (record(d.transport)?.type !== 'pty-tui') push('auth.type', 'terminal sign-in requires a pty-tui transport');
      if (!safeAppTransportArgs(auth.command)) push('auth.command', 'must be a list of safe CLI arguments');
      if (!auth.statusArgs && !auth.authFile) push('auth', 'terminal sign-in requires an auth file or status command');
      if (auth.logoutArgs !== undefined && (!safeAppTransportArgs(auth.logoutArgs) || !auth.logoutArgs.length)) {
        push('auth.logoutArgs', 'must be a non-empty list of safe CLI arguments');
      }
      if (auth.errorPattern !== undefined && !safeRegexPattern(auth.errorPattern)) push('auth.errorPattern', 'must be a safe regular expression');
      if (auth.stepTimeoutMs !== undefined && (typeof auth.stepTimeoutMs !== 'number' || !Number.isSafeInteger(auth.stepTimeoutMs)
        || auth.stepTimeoutMs < 100 || auth.stepTimeoutMs > 600000)) {
        push('auth.stepTimeoutMs', 'must be an integer between 100 and 600000');
      }
      const browser = record(auth.browser);
      if (auth.browser !== undefined && (!browser || Object.keys(browser).some(key => !['allowedOrigins', 'urlPattern'].includes(key))
        || !Array.isArray(browser.allowedOrigins) || !browser.allowedOrigins.length || browser.allowedOrigins.length > 8
        || !browser.allowedOrigins.every(origin => safePublicHttpsOrigin(origin) !== undefined)
        || browser.urlPattern !== undefined && !safeRegexPattern(browser.urlPattern))) {
        push('auth.browser', 'must list 1 to 8 public https origins and an optional safe URL pattern');
      }
      if (!Array.isArray(auth.steps) || !auth.steps.length || auth.steps.length > 8) {
        push('auth.steps', 'must list 1 to 8 terminal sign-in steps');
      } else {
        let browserStep = false;
        let typedKey = false;
        for (const [index, value] of auth.steps.entries()) {
          const field = `auth.steps[${index}]`;
          const step = record(value);
          if (!step || Object.keys(step).some(key => !['waitFor', 'type', 'submit', 'openBrowser'].includes(key))
            || !safeRegexPattern(step.waitFor) || step.submit !== undefined && typeof step.submit !== 'boolean'
            || step.openBrowser !== undefined && step.openBrowser !== true) {
            push(field, 'must have a safe screen pattern and supported actions');
            continue;
          }
          if (step.type !== undefined) {
            const input = record(step.type);
            if (!input || Object.keys(input).length !== 1 || !(typeof input.text === 'string' && input.text.length <= 256 && !CONTROL_CHARS.test(input.text)
              || typeof input.vault === 'string' && ID_PATTERN.test(input.vault) && (id === undefined || input.vault === id))) {
              push(`${field}.type`, 'must be short literal text or the app’s own vault key');
            }
          }
          if (step.openBrowser) {
            if (!browser || browserStep || typedKey || step.type !== undefined || step.submit !== undefined) {
              push(field, 'must open one configured browser before typing a vault key');
            }
            browserStep = true;
          }
          typedKey ||= record(step.type)?.vault !== undefined;
          if (index === auth.steps.length - 1 && (step.type !== undefined || step.submit !== undefined || step.openBrowser)) {
            push(field, 'the last step must wait for terminal sign-in confirmation');
          }
        }
        if (browser && !browserStep) push('auth.browser', 'requires an openBrowser step');
      }
    } else if (auth.type === 'browser-url' || auth.type === 'device-code') {
      const allowed = auth.type === 'browser-url'
        ? [...commonAuth, 'command', 'allowedOrigins', 'urlPattern', 'pty', 'expect', 'logoutArgs']
        : [...commonAuth, 'command', 'allowedOrigins', 'urlPattern', 'codePattern', 'codeQueryParam', 'pty', 'logoutArgs'];
      for (const key of Object.keys(auth)) if (!allowed.includes(key)) push(`auth.${key}`, 'unknown auth field');
      if (!safeArgList(auth.command, 16) || !auth.command.length) push('auth.command', 'must be a non-empty list of safe CLI arguments');
      if (auth.logoutArgs !== undefined && (!safeArgList(auth.logoutArgs, 16) || !auth.logoutArgs.length)) {
        push('auth.logoutArgs', 'must be a non-empty list of safe CLI arguments');
      }
      if (!Array.isArray(auth.allowedOrigins) || !auth.allowedOrigins.length || auth.allowedOrigins.length > 8
        || !auth.allowedOrigins.every(origin => safePublicHttpsOrigin(origin) !== undefined)) {
        push('auth.allowedOrigins', 'must list 1 to 8 public https origins');
      }
      if (auth.urlPattern !== undefined && !safeRegexPattern(auth.urlPattern)) push('auth.urlPattern', 'must be a safe regular expression');
      if (auth.pty !== undefined && typeof auth.pty !== 'boolean') push('auth.pty', 'must be a boolean');
      if (auth.type === 'device-code' && !safeRegexPattern(auth.codePattern)) push('auth.codePattern', 'must be a safe regular expression');
      if (auth.type === 'device-code' && auth.codeQueryParam !== undefined
        && (typeof auth.codeQueryParam !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(auth.codeQueryParam))) {
        push('auth.codeQueryParam', 'must be a simple query parameter name');
      }
      if (auth.type === 'browser-url' && auth.expect !== undefined) {
        if (!Array.isArray(auth.expect) || auth.expect.length > 8) {
          push('auth.expect', 'must be at most 8 expect steps');
        } else {
          for (let i = 0; i < auth.expect.length; i++) {
            const step = record(auth.expect[i]);
            if (!step || !safeRegexPattern(step.match) || typeof step.send !== 'string' || step.send.length > 64) {
              push(`auth.expect[${i}]`, 'must have safe regex match and short send string');
            }
          }
        }
      }
    } else {
      push('auth.type', 'must be none, terminal, browser-url, or device-code');
    }
  }
  // Validate transport
  const transport = record(d.transport);
  if (!transport) {
    push('transport', 'must be a JSON object');
  } else if (transport.type === 'oneshot-exec') {
    for (const key of Object.keys(transport)) if (!['type', 'args', 'promptInput', 'resumeArgs', 'output', 'errors'].includes(key)) push(`transport.${key}`, 'unknown transport field');
    if (!safeArgList(transport.args, 32)) push('transport.args', 'must be a list of safe CLI arguments');
    if (!['arg', 'stdin', 'file'].includes(String(transport.promptInput))) push('transport.promptInput', 'must be arg, stdin, or file');
    if (transport.resumeArgs !== undefined && !safeArgList(transport.resumeArgs, 16)) push('transport.resumeArgs', 'must be a list of safe CLI arguments');
    const out = record(transport.output);
    if (!out || !['plain', 'json', 'jsonl'].includes(String(out.format))) {
      push('transport.output', 'must specify format plain, json, or jsonl');
    } else {
      for (const key of Object.keys(out)) if (!['format', 'textPath', 'sessionIdPath', 'eventTypeField', 'eventTypeValue'].includes(key)) push(`transport.output.${key}`, 'unknown output field');
      if (out.textPath !== undefined && (typeof out.textPath !== 'string' || !SAFE_DOT_PATH_PATTERN.test(out.textPath))) push('transport.output.textPath', 'must be a safe dot path');
      if (out.sessionIdPath !== undefined && (typeof out.sessionIdPath !== 'string' || !SAFE_DOT_PATH_PATTERN.test(out.sessionIdPath))) push('transport.output.sessionIdPath', 'must be a safe dot path');
      if (out.eventTypeField !== undefined && (typeof out.eventTypeField !== 'string' || !SAFE_DOT_PATH_PATTERN.test(out.eventTypeField))) push('transport.output.eventTypeField', 'must be a safe dot path');
      if (out.eventTypeValue !== undefined && (!nonBlank(out.eventTypeValue) || out.eventTypeValue.length > 64 || CONTROL_CHARS.test(out.eventTypeValue))) push('transport.output.eventTypeValue', 'must be a short non-blank string');
    }
  } else if (transport.type === 'acp') {
    for (const key of Object.keys(transport)) if (!['type', 'args', 'modelOption', 'modelProvider', 'mode', 'errors'].includes(key)) push(`transport.${key}`, 'unknown transport field');
    if (!safeArgList(transport.args, 32)) push('transport.args', 'must be a list of safe CLI arguments');
    if (transport.modelOption !== undefined && (!nonBlank(transport.modelOption) || transport.modelOption.length > 128 || CONTROL_CHARS.test(transport.modelOption))) push('transport.modelOption', 'must be a non-blank string');
    if (transport.modelProvider !== undefined && (typeof transport.modelProvider !== 'string' || !ID_PATTERN.test(transport.modelProvider))) push('transport.modelProvider', 'must be a provider ID');
    if (transport.mode !== undefined && (!nonBlank(transport.mode) || transport.mode.length > 64 || CONTROL_CHARS.test(transport.mode))) push('transport.mode', 'must be a non-blank string');
  } else if (transport.type === 'local-http') {
    for (const key of Object.keys(transport)) if (!['type', 'args', 'urlPattern', 'portPattern', 'apiPath', 'healthPath', 'startupTimeoutMs', 'idleTimeoutMs', 'errors'].includes(key)) push(`transport.${key}`, 'unknown transport field');
    if (!safeAppTransportArgs(transport.args)) push('transport.args', 'must be a list of safe CLI arguments');
    if (!transport.urlPattern && !transport.portPattern && !(Array.isArray(transport.args) && transport.args.some(arg => typeof arg === 'string' && arg.includes('{{port}}')))) {
      push('transport', 'must locate the server via a startup pattern or {{port}}');
    }
    for (const key of ['urlPattern', 'portPattern'] as const) {
      if (transport[key] !== undefined && !safeRegexPattern(transport[key])) push(`transport.${key}`, 'must be a safe regular expression');
    }
    for (const key of ['apiPath', 'healthPath'] as const) {
      if ((key === 'apiPath' || transport[key] !== undefined) && !safeApiPath(transport[key])) push(`transport.${key}`, 'must be a safe absolute HTTP path');
    }
    for (const key of ['startupTimeoutMs', 'idleTimeoutMs'] as const) {
      const value = transport[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 100 || value > 600000)) {
        push(`transport.${key}`, 'must be an integer between 100 and 600000');
      }
    }
  } else if (transport.type === 'pty-tui') {
    for (const key of Object.keys(transport)) if (!['type', 'args', 'readyPattern', 'promptPattern', 'settleMs', 'submit', 'answers', 'output', 'errors'].includes(key)) push(`transport.${key}`, 'unknown transport field');
    if (!safeAppTransportArgs(transport.args)) push('transport.args', 'must be a list of safe CLI arguments');
    for (const key of ['readyPattern', 'promptPattern'] as const) {
      if (transport[key] !== undefined && !safeRegexPattern(transport[key])) push(`transport.${key}`, 'must be a safe regular expression');
    }
    if (transport.submit !== undefined && transport.submit !== 'bracketed-paste') push('transport.submit', 'must be bracketed-paste');
    if (transport.answers !== undefined) {
      if (!Array.isArray(transport.answers) || transport.answers.length > 8) {
        push('transport.answers', 'must be at most 8 answer steps');
      } else {
        transport.answers.forEach((value, i) => {
          const step = record(value);
          if (!step || Object.keys(step).some(key => key !== 'match' && key !== 'send') || !safeRegexPattern(step.match)
            || typeof step.send !== 'string' || step.send.length > 64 || /[\u0000-\u001f\u007f-\u009f]/u.test(step.send)) {
            push(`transport.answers[${i}]`, 'must have a safe regex match and a short printable send string');
          }
        });
      }
    }
    if (transport.settleMs !== undefined && (typeof transport.settleMs !== 'number' || !Number.isSafeInteger(transport.settleMs) || transport.settleMs < 50 || transport.settleMs > 30000)) {
      push('transport.settleMs', 'must be an integer between 50 and 30000');
    }
    const out = record(transport.output);
    if (out?.type === 'persisted-json') {
      if (!safePersistedOutputPath(out.path)) push('transport.output.path', 'must be a safe relative path inside app home');
      if (typeof out.textPath !== 'string' || !SAFE_DOT_PATH_PATTERN.test(out.textPath)) push('transport.output.textPath', 'must be a safe dot path');
      for (const key of ['completePath', 'errorPath'] as const) {
        if (out[key] !== undefined && (typeof out[key] !== 'string' || !SAFE_DOT_PATH_PATTERN.test(out[key]))) {
          push(`transport.output.${key}`, 'must be a safe dot path');
        }
      }
      for (const key of Object.keys(out)) if (!['type', 'path', 'textPath', 'completePath', 'errorPath'].includes(key)) push(`transport.output.${key}`, 'unknown output field');
    } else if (out?.type === 'screen-idle') {
      if (!safeRegexPattern(out.textPattern)) push('transport.output.textPattern', 'must identify the reply with a safe regular expression');
      if (out.completion !== undefined && out.completion !== 'prompt' && out.completion !== 'exit') {
        push('transport.output.completion', 'must be prompt or exit');
      }
      if (out.completion !== 'exit' && transport.promptPattern === undefined) {
        push('transport.promptPattern', 'required for screen-idle prompt completion');
      }
      for (const key of Object.keys(out)) if (!['type', 'textPattern', 'completion'].includes(key)) push(`transport.output.${key}`, 'unknown output field');
    } else {
      push('transport.output', 'must specify persisted-json or screen-idle');
    }
  } else {
    push('transport.type', 'unknown declarative app transport');
  }
  if (transport?.errors !== undefined) {
    const errs = record(transport.errors);
    if (!errs) push('transport.errors', 'must be an object');
    else for (const [key, pattern] of Object.entries(errs)) {
      if (!['quota', 'loggedOut', 'refused'].includes(key)) push(`transport.errors.${key}`, 'unknown error class');
      else if (!safeRegexPattern(pattern)) push(`transport.errors.${key}`, 'must be a safe regular expression');
    }
  }
  // Validate seedFiles (non-secret initial config files written into sandbox home if absent)
  if (d.seedFiles !== undefined) {
    const seedFiles = record(d.seedFiles);
    if (!seedFiles || Object.keys(seedFiles).length > 16) {
      push('seedFiles', 'must be a JSON object with at most 16 entries');
    } else {
      for (const [relPath, content] of Object.entries(seedFiles)) {
        if (!safeRelFilePath(relPath)) {
          push(`seedFiles.${relPath}`, 'must be a safe relative file path inside app home');
        } else if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 4096 || TEXT_CONTROL_CHARS.test(content)) {
          push(`seedFiles.${relPath}`, 'must be plain text of at most 4096 bytes without control characters');
        }
      }
    }
  }
  // Validate env
  if (d.env !== undefined) {
    const env = record(d.env);
    if (!env || Object.keys(env).length > 32) {
      push('env', 'must be a JSON object with at most 32 entries');
    } else {
      for (const [key, val] of Object.entries(env)) {
        if (!SAFE_ENV_KEY_PATTERN.test(key) || FORBIDDEN_ENV_KEY_PATTERN.test(key)) push(`env.${key}`, 'unsafe or reserved environment variable name');
        else if (typeof val !== 'string' || val.length > 512 || CONTROL_CHARS.test(val)) push(`env.${key}`, 'must be a safe string value');
      }
    }
  }
  if (!nonBlank(d.disclosure) || d.disclosure.length > DISCLOSURE_MAX || TEXT_CONTROL_CHARS.test(d.disclosure)) push('disclosure', DECLARATIVE_RULES.disclosure);
  if (typeof d.policyVersion !== 'string' || !POLICY_VERSION_PATTERN.test(d.policyVersion)) push('policyVersion', DECLARATIVE_RULES.policyVersion);
  if (!safePublicHttpsUrl(d.policyUrl)) push('policyUrl', DECLARATIVE_RULES.policyUrl);
  if (d.name !== undefined && (!nonBlank(d.name) || d.name.length > NAME_MAX || CONTROL_CHARS.test(d.name))) push('name', DECLARATIVE_RULES.name);
  if (d.timeoutMs !== undefined && (typeof d.timeoutMs !== 'number' || !Number.isSafeInteger(d.timeoutMs) || d.timeoutMs < 1000 || d.timeoutMs > 600000)) {
    push('timeoutMs', 'must be an integer between 1000 and 600000');
  }
  return errors;
}
// One adapter entry's schema violations, with fixed rule text. Empty means valid.
export function adapterErrors(value: unknown, families = bundledModels): RegistryError[] {
  const a = record(value);
  if (!a) return [{ field: 'entry', rule: 'must be a JSON object' }];
  const errors: RegistryError[] = [];
  const check = (ok: unknown, field: keyof typeof ADAPTER_RULES) => { if (!ok && !errors.some(error => error.field === field)) errors.push({ field, rule: ADAPTER_RULES[field] }); };
  const id = typeof a.id === 'string' && ID_PATTERN.test(a.id) ? a.id : undefined;
  const known = id !== undefined && knownAdapters.has(id);
  const disabled = id !== undefined && disabledAdapters.has(id);
  const declarativeInstall = a.install === DECLARATIVE_OPENAI_INSTALL;
  const declarativeAppInstall = a.install === DECLARATIVE_APP_INSTALL;
  const promoted = known && declarativeInstall && findBundledOpenAiRoute(id!);
  const futureDeclarative = typeof a.install === 'string' && FUTURE_DECLARATIVE_INSTALL.test(a.install) && !declarativeInstall && !declarativeAppInstall;
  const modalities = Array.isArray(a.modalities) ? a.modalities as unknown[] : undefined;
  check(id, 'id');
  check(KINDS.includes(a.kind as never), 'kind');
  check(TIERS.includes(a.tier as never), 'tier');
  check(typeof a.weight === 'number' && Number.isFinite(a.weight) && a.weight > 0 && a.weight <= 1, 'weight');
  check(modalities && modalities.length && modalities.every(m => MODALITIES.includes(m as never)) && new Set(modalities).size === modalities.length, 'modalities');
  check(typeof a.install === 'string' && (NPM_INSTALL.test(a.install) || known && a.install === installers[id as string] || promoted || !known && !disabled && (declarativeInstall || declarativeAppInstall || futureDeclarative)), 'install');
  const primary = a.model ?? (Array.isArray(a.models) ? a.models[0] : undefined);
  // Any model may be listed; the model gate grades it. A model scored below the
  // margin may not. Context is checked at dispatch against the provider's own value.
  const routable = (id: unknown) => nonBlank(id) && id.length <= MODEL_MAX && !CONTROL_CHARS.test(id) && !benchmarkRejects(id, families);
  check(a.model === undefined || routable(a.model), 'model');
  check(a.models === undefined || Array.isArray(a.models) && a.models.length && a.models.length <= MODELS_MAX
    && a.models.every(routable) && (a.model === undefined || a.models.includes(a.model)) && new Set(a.models).size === a.models.length, 'models');
  check(a.trialOnly === undefined || a.trialOnly === true && a.tier === 'experimental', 'trialOnly');
  check(a.status === undefined || STATUSES.includes(a.status as never), 'status');
  check(a.hints === undefined || hintsValid(a.hints), 'hints');
  check(a.expires === undefined || dayValid(a.expires), 'expires');
  check(a.signup === undefined || httpsUrl(a.signup), 'signup');
  // Known adapters keep their shipped kind and installer. The registry declares input modalities.
  if (known) {
    check(a.kind === (modelAdapters.has(id as string) ? 'model' : 'agent'), 'kind');
    check(promoted || a.install === installers[id as string], 'install');
    check(modalities?.includes('text'), 'modalities');
    check(pinnedModels[id as string] === undefined || primary === pinnedModels[id as string], 'model');
    if (promoted) {
      const config = record(a.declarative);
      const trusted = promotedOpenAiConfig(id!);
      const shipped = rawRegistry.adapters.find(adapter => adapter.id === id);
      check(shipped?.model && primary === shipped.model && (a.models === undefined || isDeepStrictEqual(a.models, [shipped.model])), 'model');
      check(a.signup === shipped?.signup && safePublicHttpsUrl(a.signup), 'signup');
      check(trusted && config && sameOpenAiAccess(config, trusted), 'declarative');
      errors.push(...declarativeErrors(config));
    } else check(a.declarative === undefined, 'declarative');
    check(a.declarativeApp === undefined, 'declarativeApp');
  } else if (declarativeInstall && !disabled) {
    check(a.kind === 'model', 'kind');
    check(!modalities || modalities.every(m => m === 'text'), 'modalities');
    check(nonBlank(primary) && primary.length <= MODEL_MAX && !CONTROL_CHARS.test(primary), 'model');
    check(safePublicHttpsUrl(a.signup), 'signup');
    check(hintsValid(a.hints), 'hints');
    check(dayValid(a.expires), 'expires');
    check(a.declarativeApp === undefined, 'declarativeApp');
    errors.push(...declarativeErrors(a.declarative));
    const api = record(a.declarative);
    for (const field of ['implicitConsent', 'vaultService', 'legacyCredential', 'compatibleApi', 'freeOfferGate', 'anonymousGateway']) {
      if (api?.[field] !== undefined) errors.push({ field: `declarative.${field}`, rule: 'reserved for migrated receipts' });
    }
  } else if (declarativeAppInstall && !disabled) {
    const appCfg = record(a.declarativeApp);
    const expectedKind = appCfg?.execution === 'delegated' ? 'agent' : 'model';
    check(a.kind === expectedKind, 'kind');
    check(!modalities || modalities.every(m => m === 'text'), 'modalities');
    check(a.signup === undefined || safePublicHttpsUrl(a.signup), 'signup');
    check(a.declarative === undefined, 'declarative');
    errors.push(...declarativeAppErrors(a.declarativeApp, id));
  } else {
    check(a.declarative === undefined, 'declarative');
    check(a.declarativeApp === undefined, 'declarativeApp');
  }
  return errors;
}
// One candidate entry's schema violations, with fixed rule text. Empty means valid.
export function candidateErrors(value: unknown): RegistryError[] {
  const c = record(value);
  if (!c) return [{ field: 'entry', rule: 'must be a JSON object' }];
  const errors: RegistryError[] = [];
  const check = (ok: unknown, field: keyof typeof CANDIDATE_RULES) => { if (!ok) errors.push({ field, rule: CANDIDATE_RULES[field] }); };
  check(typeof c.id === 'string' && ID_PATTERN.test(c.id), 'id');
  check(httpsUrl(c.signup), 'signup');
  check(hintsValid(c.hints), 'hints');
  check(c.name === undefined || nonBlank(c.name) && c.name.length <= NAME_MAX, 'name');
  check(c.models === undefined || Array.isArray(c.models) && c.models.length && c.models.length <= MODELS_MAX && c.models.every(nonBlank)
    && new Set(c.models).size === c.models.length, 'models');
  check(c.docs === undefined || httpsUrl(c.docs), 'docs');
  check(c.notes === undefined || typeof c.notes === 'string' && c.notes.length <= NOTES_MAX, 'notes');
  if (c.blockedGate !== undefined) {
    const gate = record(c.blockedGate);
    if (!gate) {
      check(false, 'blockedGate');
    } else {
      if (!CANDIDATE_BLOCKED_GATE_REASONS.includes(gate.reason as never)) {
        errors.push({
          field: 'blockedGate.reason',
          rule: gate.reason === 'captcha'
            ? 'captcha is a transient gate and must never be recorded as a permanent blockedGate'
            : `must be one of ${CANDIDATE_BLOCKED_GATE_REASONS.join(', ')}`
        });
      }
      if (!checkedAtValid(gate.checkedAt)) {
        errors.push({ field: 'blockedGate.checkedAt', rule: 'must be a valid YYYY-MM-DD day or UTC ISO-8601 timestamp' });
      }
      if (gate.notes !== undefined && (typeof gate.notes !== 'string' || gate.notes.length > NOTES_MAX || TEXT_CONTROL_CHARS.test(gate.notes))) {
        errors.push({ field: 'blockedGate.notes', rule: CANDIDATE_RULES.notes });
      }
      for (const key of Object.keys(gate)) {
        if (!['reason', 'checkedAt', 'notes'].includes(key)) {
          errors.push({ field: `blockedGate.${key}`, rule: 'is not a blockedGate field' });
        }
      }
    }
  }
  for (const key of Object.keys(c)) if (!CANDIDATE_FIELDS.includes(key as never)) errors.push({ field: key, rule: 'is not a candidate field' });
  return errors;
}
export function validateRegistry(value: unknown): Registry {
  const fail = () => { throw new Error('Invalid adapter registry'); };
  const registry = record(value);
  if (!registry || registry.version !== 1 || typeof registry.published !== 'string' || !PUBLISHED_PATTERN.test(registry.published) || !Number.isFinite(Date.parse(registry.published))
    || !Array.isArray(registry.adapters) || registry.adapters.length > ADAPTERS_MAX
    || (!registry.adapters.length && !Array.isArray(registry.retired))) return fail();
  const ids = new Set<string>();
  const versioned = Object.hasOwn(registry, 'versionedModelFamilies');
  const families = readModelFamilies(versioned ? registry.versionedModelFamilies : registry.modelFamilies ?? bundledModels);
  const skipped = new Set<string>();
  const weights = { stable: 0, experimental: 0 };
  for (const item of registry.adapters as unknown[]) {
    const entry = record(item);
    const config = record(entry?.declarativeApp);
    const transport = record(config?.transport);
    const future = entry?.install === DECLARATIVE_APP_INSTALL && typeof transport?.type === 'string'
      && ID_PATTERN.test(transport.type) && !declarativeAppTransportTypes.has(transport.type);
    // Check the rest of the entry with an inert known transport. Unknown entries
    // cannot reach setup, routing, or a sandbox, but still count towards feed weights.
    const checked = future ? { ...entry, declarativeApp: { ...config, transport: { type: 'acp', args: [] } } } : item;
    if (adapterErrors(checked, families).length) return fail();
    const a = item as Adapter;
    if (ids.has(a.id)) return fail();
    ids.add(a.id);
    if (future) skipped.add(a.id);
    weights[a.tier] += a.weight;
  }
  for (const [field, allowed] of [['declarativeMigrations', originalMigrations], ['openAiMigrations', currentMigrations]] as const) {
    if (!(field in registry)) continue;
    const migrations = record(registry[field]);
    if (!migrations) return fail();
    for (const [id, config] of Object.entries(migrations)) {
      const adapter = (registry.adapters as Adapter[]).find(entry => entry.id === id);
      if (!allowed.has(id) || declarativeErrors(config).length
        || (field === 'openAiMigrations') !== Boolean(record(config)?.compatibleApi || record(config)?.freeOfferGate || record(config)?.anonymousGateway)
        || adapter && (adapter.kind !== 'model' || !safePublicHttpsUrl(adapter.signup ?? (record(config)?.anonymousGateway ? record(config)?.policyUrl : undefined))
          || !nonBlank(adapter.model) || adapter.model.length > MODEL_MAX || CONTROL_CHARS.test(adapter.model))) return fail();
    }
  }
  if ('nativeBrowserAuth' in registry) {
    const entries = record(registry.nativeBrowserAuth);
    if (!entries || Object.keys(entries).length > ADAPTERS_MAX) return fail();
    for (const [id, value] of Object.entries(entries)) {
      const auth = record(value), query = record(auth?.query);
      if (!knownAdapters.has(id) || !auth || Object.keys(auth).some(key => !['url', 'query', 'goal'].includes(key))
        || !safePublicHttpsUrl(auth.url) || new URL(auth.url as string).search || new URL(auth.url as string).hash
        || !hintsValid(auth.goal) || auth.query !== undefined && (!query || Object.keys(query).some(key => !['field', 'pattern', 'only'].includes(key))
          || typeof query.field !== 'string' || !/^[a-z_]{1,32}$/.test(query.field)
          || query.pattern !== undefined && !safeRegexPattern(query.pattern)
          || query.only !== undefined && typeof query.only !== 'boolean')) return fail();
    }
  }
  if ('retired' in registry) {
    if (!Array.isArray(registry.retired) || !registry.retired.length || registry.retired.length > ADAPTERS_MAX) return fail();
    for (const id of registry.retired) {
      if (typeof id !== 'string' || !ID_PATTERN.test(id) || ids.has(id)) return fail();
      ids.add(id);
    }
  }
  if (weights.stable && weights.experimental && (weights.stable > TIER_TOTALS.stable + 1e-9 || weights.experimental > TIER_TOTALS.experimental + 1e-9)) return fail();
  if ('candidates' in registry) {
    if (!Array.isArray(registry.candidates) || registry.candidates.length > CANDIDATES_MAX) return fail();
    for (const item of registry.candidates as unknown[]) {
      if (candidateErrors(item).length) return fail();
      const candidate = item as Candidate;
      if (ids.has(candidate.id)) return fail();
      ids.add(candidate.id);
    }
  }
  const result = structuredClone(value as Registry);
  if (versioned) {
    result.modelFamilies = families;
    delete (result as Registry & { versionedModelFamilies?: unknown }).versionedModelFamilies;
  }
  for (const adapter of result.adapters) {
    // Accept previous feeds without carrying the legacy verdict into the daemon or new feeds.
    delete (adapter as Adapter & { toolQualified?: unknown }).toolQualified;
    if (!adapter.model && adapter.models?.[0] && (isDeclarativeAdapter(adapter) || isDeclarativeAppAdapter(adapter))) adapter.model = adapter.models[0];
  }
  if (!skipped.size) return result;
  const projected = projectPublishedRegistry(result, adapter => !skipped.has(adapter.id));
  if (!projected.adapters.length) projected.retired ??= [];
  return projected;
}
// An adapter whose offer has ended (its `expires` day is over, UTC) is left out
// of the published registry and the packaged copy, so clients never see it.
// The rest of its tier is scaled up so the tier keeps its total weight.
function projectPublishedRegistry(registry: Registry, keep: (adapter: Adapter) => boolean): Registry {
  const kept = registry.adapters.filter(keep).map(adapter => structuredClone(adapter));
  if (registry.modelFamilies) return { ...structuredClone(registry), adapters: kept };
  for (const tier of ['stable', 'experimental'] as const) {
    const before = registry.adapters.filter(adapter => adapter.tier === tier).reduce((sum, adapter) => sum + adapter.weight, 0);
    const remaining = kept.filter(adapter => adapter.tier === tier);
    const after = remaining.reduce((sum, adapter) => sum + adapter.weight, 0);
    if (after > 0 && after !== before) for (const adapter of remaining) adapter.weight = Math.min(1, adapter.weight * before / after);
  }
  return { ...structuredClone(registry), adapters: kept };
}
const expiry = ({ expires }: Pick<Adapter, 'expires'>) => expires === undefined ? Infinity : Date.parse(expires) + 24 * 60 * 60 * 1000;
const ended = (adapter: Pick<Adapter, 'status' | 'expires'>, now: number) => adapter.status === 'inactive' || now >= expiry(adapter);
export function scoutRetired(adapter: Pick<Adapter, 'status' | 'expires'>, now = Date.now()): boolean {
  return adapter.status === 'expiring' || ended(adapter, now);
}
export function isRegistryRetired(registry: Registry, id: string, now = Date.now()): boolean {
  const adapter = registry.adapters.find(entry => entry.id === id);
  return adapter ? scoutRetired(adapter, now) : registry.retired?.includes(id) ?? false;
}
export function publishedRegistry(registry: Registry, now = Date.now()): Registry {
  const removed = registry.adapters.filter(adapter => ended(adapter, now));
  const published = projectPublishedRegistry(registry, adapter => !ended(adapter, now));
  if (!removed.length) return published;
  // Daemons reject differing content at the same publication timestamp.
  // Advance deterministically whenever another offer ends.
  const deadline = Math.max(Date.parse(registry.published),
    ...removed.filter(adapter => adapter.status !== 'inactive').map(expiry));
  return { ...published, published: new Date(deadline + removed.length).toISOString(), retired: [...(registry.retired ?? []), ...removed.map(adapter => adapter.id)] };
}
function legacyModalities(registry: Registry, supportedImages = legacyImageAdapters): Registry {
  return { ...registry, adapters: registry.adapters.map(adapter => supportedImages.has(adapter.id) || !adapter.modalities.includes('image')
    ? adapter : { ...adapter, modalities: adapter.modalities.filter(modality => modality !== 'image') }) };
}
// v8 clients read terminal answers, persisted-output wildcards, completePath, errorPath and
// config-file MCP delivery. Older clients send the JSON tool prompt to every inference app
// without native tools, so such an app is v8 only.
export const requiresV8App = (adapter: Adapter) => {
  if (!isDeclarativeAppAdapter(adapter)) return false;
  const app = adapter.declarativeApp;
  const transport = app.transport;
  if (typeof app.mcpToolProxy === 'object' || app.mcpToolProxy === 'acp-http' || transport.type === 'acp' && (transport.modelProvider || transport.errors)) return true;
  if (app.execution === 'inference' && transport.type !== 'local-http' && !app.mcpToolProxy) return true;
  if (transport.type !== 'pty-tui') return false;
  return transport.answers !== undefined || transport.output.type === 'persisted-json'
    && (transport.output.completePath !== undefined || transport.output.errorPath !== undefined || transport.output.path.split('/').includes('*'));
};
const requiresV5Transport = (adapter: Adapter) => isDeclarativeAppAdapter(adapter)
  && ['local-http', 'pty-tui'].includes(adapter.declarativeApp.transport.type);

// The raw file is still fetched by released clients with a strict schema.
export function validateLegacyRegistry(value: unknown): Registry {
  const registry = validateRegistry(value);
  if (registry.adapters.length !== (value as Registry).adapters.length || registry.adapters.some(requiresV5Transport)) {
    throw new Error('Add new app transports to registry/v5-apps.json');
  }
  return registry;
}

export function publishedV5Registry(base: Registry, value: unknown, now = Date.now()): Registry {
  const overlay = record(value);
  if (!overlay || !Array.isArray(overlay.adapters) || Object.keys(overlay).some(key => !['published', 'adapters'].includes(key))) {
    throw new Error('Invalid v5 app registry');
  }
  const entries: unknown[] = overlay.adapters;
  if (!entries.length && overlay.published === undefined) return publishedRegistry(base, now);
  if (typeof overlay.published !== 'string' || !PUBLISHED_PATTERN.test(overlay.published)
    || !Number.isFinite(Date.parse(overlay.published))
    || entries.some(entry => adapterErrors(entry).length || !requiresV5Transport(entry as Adapter))) {
    throw new Error('Invalid v5 app registry');
  }
  const adapters = [...base.adapters, ...entries as Adapter[]].map(adapter => ({ ...adapter }));
  for (const tier of ['stable', 'experimental'] as const) {
    const group = adapters.filter(adapter => adapter.tier === tier);
    const original = group.reduce((sum, adapter) => sum + adapter.weight, 0);
    if (base.modelFamilies && original <= TIER_TOTALS[tier] + 1e-9) continue;
    for (const adapter of group) adapter.weight *= TIER_TOTALS[tier] / original;
  }
  // An older client may have cached the same base publication. Give the
  // extended feed a newer timestamp so it can replace that strict subset.
  const result = { ...base, adapters, published: new Date(Math.max(Date.parse(base.published), Date.parse(overlay.published)) + 1).toISOString() };
  return publishedRegistry(validateRegistry(result), now);
}

// Promote a model pool only on the feed fetched by pool-aware clients.
export function publishedV6Registry(base: Registry, previous?: Registry): Registry {
  const adapters = base.adapters.map(adapter => {
    if (adapter.id !== 'kilo' || adapter.models || !adapter.model) return adapter;
    const { model, ...kilo } = adapter;
    return { ...kilo, models: [model] };
  });
  const timestamp = Date.parse(base.published) + 1;
  const feed = validateRegistry({ ...base, adapters, published: new Date(timestamp).toISOString() });
  if (!previous || timestamp > Date.parse(previous.published)) return feed;
  // A newer v5 timestamp can mask successive changes to the Kilo overlay.
  const sameTime = { ...feed, published: previous.published };
  if (isDeepStrictEqual(sameTime, previous)) return sameTime;
  return { ...feed, published: new Date(Date.parse(previous.published) + 1).toISOString() };
}

// Released readers retain their original routing preference for surviving providers.
const legacyGreat = new Set(['zro', 'tokenharbor', 'runcrate', 'livekit', 'beatapi', 'openference', 'darus', 'millionseek', 'freepi']);
function legacyLabels(registry: Registry, kiloPool = false): Registry {
  const { modelFamilies: _families, ...feed } = registry;
  const totals = { stable: 0, experimental: 0 };
  for (const adapter of feed.adapters) totals[adapter.tier] += adapter.weight;
  const candidates = feed.candidates?.map(({ blockedGate: _blockedGate, ...candidate }) => candidate);
  return { ...feed, ...(candidates ? { candidates } : {}), adapters: feed.adapters.map(adapter => {
    const { models, ...scalar } = adapter;
    const { model: _primary, ...pool } = adapter;
    const supportsPool = adapter.id === 'opencode' || kiloPool && adapter.id === 'kilo';
    const entry = !models ? adapter : supportsPool ? pool : { ...scalar, model: models[0]! };
    const weight = Math.abs(totals[entry.tier] - TIER_TOTALS[entry.tier]) < 1e-9 ? entry.weight
      : entry.weight * TIER_TOTALS[entry.tier] / totals[entry.tier];
    return { ...entry, weight, fit: legacyGreat.has(adapter.id) ? 'great' : 'possible' };
  }) };
}

// v4 clients require their original installer and modality declarations.
export function publishedV4Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postV4Adapters.has(adapter.id) && !requiresV5Transport(adapter) && !requiresV8App(adapter)), v4ImageAdapters));
}
function legacyFeed(registry: Registry): Registry {
  const { declarativeMigrations: _migrations, openAiMigrations: _openAiMigrations, nativeBrowserAuth: _nativeBrowserAuth, ...legacy } = registry;
  // The released static-feed clients reject these fields. Keep the adapter's
  // catalog and credential checks intact in the feeds that support them.
  const compatible = projectPublishedRegistry(legacy, adapter => !isDeclarativeAdapter(adapter)
    || adapter.declarative.catalog === undefined && adapter.declarative.vaultHosts === undefined);
  return previousCanonicalRegistry(legacyLabels(compatible));
}

export function previousCanonicalRegistry(registry: Registry): Registry {
  return { ...registry, adapters: registry.adapters.map(adapter => {
    if (isDeclarativeAdapter(adapter) && findBundledOpenAiRoute(adapter.id)) {
      const { declarative: _declarative, ...legacy } = adapter;
      return { ...legacy, install: installers[adapter.id]! };
    }
    if (adapter.id === 'kilo' && adapter.models) {
      const { models: _models, ...legacy } = adapter;
      return legacy;
    }
    if (!adapter.declarativeApp?.mcpToolProxy) return adapter;
    const { mcpToolProxy: _proxy, ...declarativeApp } = adapter.declarativeApp;
    return { ...adapter, declarativeApp };
  }) };
}
const requiresV4DeclarativeApp = (adapter: Adapter) =>
  isDeclarativeAppAdapter(adapter) && (adapter.declarativeApp.seedFiles !== undefined || requiresV5Transport(adapter));
function stripV4DeclarativeAppFields(registry: Registry): Registry {
  return {
    ...registry,
    adapters: registry.adapters.map(adapter => {
      if (!isDeclarativeAppAdapter(adapter)) return adapter;
      const auth = adapter.declarativeApp.auth;
      const hasLogoutArgs = auth.type !== 'none' && auth.logoutArgs !== undefined;
      const hasCodeQueryParam = auth.type === 'device-code' && auth.codeQueryParam !== undefined;
      if (!hasLogoutArgs && !hasCodeQueryParam) return adapter;
      const legacyAuth = { ...auth };
      delete legacyAuth.logoutArgs;
      if (legacyAuth.type === 'device-code') delete legacyAuth.codeQueryParam;
      return {
        ...adapter,
        declarativeApp: { ...adapter.declarativeApp, auth: legacyAuth }
      };
    })
  };
}
// Legacy v3 projection for daemons 0.10.26 to 0.10.27 (rejects declarativeApp.seedFiles, auth.logoutArgs, and auth.codeQueryParam).
export function publishedV3Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(stripV4DeclarativeAppFields(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postV4Adapters.has(adapter.id) && !requiresV4DeclarativeApp(adapter) && !requiresV8App(adapter)), v4ImageAdapters)));
}
// Legacy v2 projection for daemons 0.10.22 to 0.10.25.
export function publishedV2Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(stripV4DeclarativeAppFields(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postLegacyAdapters.has(adapter.id) && !requiresV4DeclarativeApp(adapter) && !requiresV8App(adapter)))));
}
// Legacy v1 projection for daemons <= 0.10.21 that also reject `declarative:app`.
export function publishedV1Registry(registry: Registry, now = Date.now()): Registry {
  return legacyFeed(legacyModalities(projectPublishedRegistry(publishedRegistry(registry, now),
    adapter => !postLegacyAdapters.has(adapter.id) && adapter.install !== DECLARATIVE_APP_INSTALL)));
}
declare const GRUNT_MCP_TOOL_PROXIES: unknown;
const packagedMcpToolProxies = new URL('./registry/mcp-tool-proxies.json', import.meta.url);
const mcpToolProxies = (typeof GRUNT_MCP_TOOL_PROXIES !== 'undefined' ? GRUNT_MCP_TOOL_PROXIES
  : JSON.parse(readFileSync(existsSync(packagedMcpToolProxies)
    ? packagedMcpToolProxies : new URL('../registry/mcp-tool-proxies.json', import.meta.url), 'utf8'))) as Record<string, unknown>;

export function nativeMcpToolProxy(id: 'mistral-vibe') {
  return mcpToolProxies[id] === 'vibe-http';
}

// The previous release fetches registry/adapters.json directly and rejects new adapter fields.
function withMcpToolProxies(registry: Registry): Registry {
  const source = structuredClone(registry);
  for (const [id, mode] of Object.entries(mcpToolProxies)) {
    if (id === 'mistral-vibe') {
      if (!nativeMcpToolProxy(id)) throw new Error(`Invalid MCP proxy for ${id}`);
      continue;
    }
    const adapter = source.adapters.find(entry => entry.id === id);
    if (!adapter && (source.retired?.includes(id) || source.candidates?.some(candidate => candidate.id === id)) && mode === 'copilot-http') continue;
    if (!isDeclarativeAppAdapter(adapter) || mode !== 'copilot-http') throw new Error(`Invalid MCP proxy for ${id}`);
    adapter.declarativeApp.mcpToolProxy = mode;
  }
  return validateRegistry(source);
}
const packaged = new URL('./registry/adapters.json', import.meta.url);
const packageRegistry = existsSync(packaged);
const rawRegistry = JSON.parse(readFileSync(packageRegistry ? packaged : new URL('../registry/adapters.json', import.meta.url), 'utf8')) as Registry;

interface BundledOpenAiRoute {
  servedModelAliases: string[];
  quotaPolicy: QuotaPolicy;
  setupNotice: { success: string; failure: string };
}

const routeFile = new URL(packageRegistry ? './registry/openai-routes.json' : '../registry/openai-routes.json', import.meta.url);
declare const GRUNT_OPENAI_ROUTES: unknown;
const rawOpenAiRoutes = record(typeof GRUNT_OPENAI_ROUTES !== 'undefined' ? GRUNT_OPENAI_ROUTES : JSON.parse(readFileSync(routeFile, 'utf8')));
if (!rawOpenAiRoutes) throw new Error('Invalid bundled OpenAI routes');
const bundledOpenAiRoutes = rawOpenAiRoutes as Record<string, BundledOpenAiRoute>;
for (const [id, route] of Object.entries(bundledOpenAiRoutes)) {
  if (!Object.hasOwn(rawRegistry.openAiMigrations ?? {}, id) || !record(route)
    || Object.keys(route).some(key => !['servedModelAliases', 'quotaPolicy', 'setupNotice'].includes(key))
    || !servedModelAliasesValid(route.servedModelAliases) || !isQuotaPolicy(route.quotaPolicy)
    || !safePublicHttpsUrl(route.quotaPolicy.documentation) || !record(route.setupNotice)
    || Object.keys(route.setupNotice).length !== 2 || !hintsValid(route.setupNotice.success) || !hintsValid(route.setupNotice.failure)) {
    throw new Error(`Invalid bundled OpenAI route ${id}`);
  }
}

export function findBundledOpenAiRoute(id: string): BundledOpenAiRoute | undefined {
  return Object.hasOwn(bundledOpenAiRoutes, id) ? bundledOpenAiRoutes[id] : undefined;
}

function promotedOpenAiConfig(id: string): DeclarativeOpenAiConfig | undefined {
  const route = findBundledOpenAiRoute(id);
  const config = rawRegistry.openAiMigrations?.[id];
  if (!route || !config?.compatibleApi) return;
  const { modelAttestation: _legacy, ...compatibleApi } = config.compatibleApi;
  return { ...config, quotaPolicy: route.quotaPolicy, compatibleApi: { ...compatibleApi, servedModelAliases: route.servedModelAliases } };
}

function sameOpenAiAccess(candidate: Record<string, unknown>, trusted: DeclarativeOpenAiConfig): boolean {
  const { quotaPolicy: _candidateQuota, ...candidateAccess } = candidate;
  const { quotaPolicy: _trustedQuota, ...trustedAccess } = trusted;
  // A feed can report quota changes. Only shipped policy can relax an existing
  // receipt check or authorize a different account, model identity or origin.
  return isDeepStrictEqual(candidateAccess, trustedAccess);
}

const loadedRegistry = validateRegistry({ modelFamilies: bundledModels, ...rawRegistry });
export const bundledRegistry = packageRegistry || typeof GRUNT_DAEMON_BUNDLE !== 'undefined' ? loadedRegistry : withMcpToolProxies(loadedRegistry);

export function resolveRegistryMigrations(registry: Registry): Registry {
  let changed = false;
  const adapters = registry.adapters.map(adapter => {
    if (hasShippedAppMigration(adapter.id) && adapter.install === installers[adapter.id] && !registry.retired?.includes(adapter.id)) {
      const model = adapter.model ?? adapter.models?.[0];
      if (model) {
        changed = true;
        return { ...adapter, model, install: DECLARATIVE_APP_INSTALL, declarativeApp: shippedApps[adapter.id]! };
      }
    }
    if (!migratedAdapters.has(adapter.id) || adapter.install !== installers[adapter.id]) return adapter;
    if (registry.retired?.includes(adapter.id)) return adapter;
    const migration = registry.declarativeMigrations?.[adapter.id];
    const bundled = bundledRegistry.adapters.find(entry => entry.id === adapter.id);
    const retiredDefaults = retiredMigrationDefaults[adapter.id];
    const fallback = bundledRegistry.declarativeMigrations?.[adapter.id] ?? bundledRegistry.openAiMigrations?.[adapter.id];
    const model = adapter.model ?? adapter.models?.[0] ?? pinnedModels[adapter.id];
    const signup = bundled?.signup
      ?? retiredDefaults?.signup
      ?? (fallback?.anonymousGateway ? fallback.policyUrl : undefined);
    if (!fallback || !model || !signup) return adapter;
    changed = true;
    // Legacy clients only understand their original migration map. The newer
    // transport and login contracts ship with the executable that implements them.
    let declarative = migration ?? promotedOpenAiConfig(adapter.id) ?? fallback;
    let resolvedModel = model;
    let resolvedModels = adapter.models;
    if ((adapter.id === 'darus' || adapter.id === 'aperture-ai') && model === bundled?.model) {
      // Older feeds pin the wire alias and may still carry an older gateway or model.
      const catalogModel = fallback.catalog?.equals?.id;
      if (typeof catalogModel === 'string') {
        resolvedModel = catalogModel;
        if (resolvedModels) resolvedModels = [catalogModel];
        if (declarative.catalog?.equals?.id !== resolvedModel) declarative = fallback;
      }
    }
    // A legacy feed cannot extend the promotion baked into the client.
    const expires = [adapter.expires, bundled?.expires ?? retiredDefaults?.expires]
      .filter((day): day is string => day !== undefined).sort()[0];
    return { ...adapter, model: resolvedModel, ...(resolvedModels ? { models: resolvedModels } : {}), signup, install: DECLARATIVE_OPENAI_INSTALL, declarative, ...(expires ? { expires } : {}) };
  });
  return changed ? { ...registry, adapters } : registry;
}

// The legacy raw file and feeds keep the old descriptors for released clients.
// V9 carries first-class OpenAI descriptors for routes that have completed the move.
function publishedOpenAiRegistry(registry: Registry): Registry {
  const legacy = publishedRegistry(registry);
  const { adapters } = resolveRegistryMigrations(legacy);
  return validateRegistry({
    ...legacy,
    published: new Date(Date.parse(legacy.published) + 1).toISOString(),
    adapters: legacy.adapters.map((adapter, index) => findBundledOpenAiRoute(adapter.id) ? adapters[index] : adapter)
  });
}

export function publishedV9Registry(registry: Registry): Registry {
  return publishedOpenAiRegistry(projectPublishedRegistry(registry, adapter => !adapter.trialOnly));
}

// v10 readers enforce the experimental model gate on explicitly trial-only adapters.
export function publishedV10Registry(registry: Registry): Registry {
  const feed = publishedOpenAiRegistry(registry);
  return { ...feed, published: new Date(Date.parse(feed.published) + 1).toISOString() };
}

function withoutRecords(registry: Registry): Registry {
  const { modelFamilies: _records, ...feed } = registry;
  return feed;
}
// Previously released readers only accept unversioned board names. They read
// modelFamilies, while current readers use the complete records when present.
export function withVersionedModelBoards(feed: Registry): Registry & { versionedModelFamilies?: ModelFamily[] } {
  const versionedModelFamilies = feed.modelFamilies;
  const hasVersionedBoard = ({ benchmark }: ModelFamily) => benchmark !== undefined
    && !LEGACY_BENCHMARK_BOARDS.some(board => board === benchmark.board);
  if (!versionedModelFamilies?.some(hasVersionedBoard)) return feed;
  const modelFamilies = versionedModelFamilies.map(model => {
    if (!hasVersionedBoard(model)) return model;
    const { benchmark: _benchmark, ...legacy } = model;
    return legacy;
  });
  return { ...feed, modelFamilies, versionedModelFamilies };
}

function writePublication(output: string, feed: Registry) {
  feed = withVersionedModelBoards(feed);
  if (existsSync(output)) {
    const previous = JSON.parse(readFileSync(output, 'utf8'));
    const floor = Date.parse(previous.published);
    if (!Number.isFinite(floor)) throw new Error('Invalid previous publication');
    if (floor >= Date.parse(feed.published)) {
      const sameTime = JSON.parse(JSON.stringify({ ...feed, published: previous.published }));
      const unchanged = previous.sha256
        ? createHash('sha256').update(`${JSON.stringify(sameTime, null, 2)}\n`).digest('hex') === previous.sha256
        : isDeepStrictEqual(sameTime, previous);
      feed.published = unchanged ? previous.published : new Date(floor + 1).toISOString();
    }
  }
  writeFileSync(output, `${JSON.stringify(feed, null, 2)}\n`);
}

if (typeof GRUNT_DAEMON_BUNDLE === 'undefined' && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = process.argv[2] ?? 'registry/adapters.json';
  const data: unknown = JSON.parse(readFileSync(input, 'utf8'));
  const canonical = resolve(input) === fileURLToPath(new URL('../registry/adapters.json', import.meta.url));
  const registry = canonical ? validateLegacyRegistry(data) : validateRegistry(data);
  // `tsx src/registry.ts <input> --publish <output>` writes the v4 compatibility feed.
  // `tsx src/registry.ts <input> --publish-v3 <output>` omits v4 declarativeApp fields (seedFiles, logoutArgs) for 0.10.26.
  // `tsx src/registry.ts <input> --publish-v2 <output>` also restricts image/cloudflare to what 0.10.22 to 0.10.25 accept.
  // `tsx src/registry.ts <input> --publish-v1 <output>` also omits `declarative:app` entries for <= 0.10.21 daemons.
  // `--publish-v8` writes the full feed for gate-aware clients (model records, every adapter).
  // `--publish-v7` and earlier feeds go to clients that give every listed model full weight,
  // so they carry only releasedModelFeed's models.
  const explicit = process.argv.indexOf('--publish-v9');
  if (explicit > 0) {
    const output = process.argv[explicit + 1];
    if (!output) throw new Error('Usage: tsx src/registry.ts <v8 feed> --publish-v9 <output>');
    writePublication(output, publishedV9Registry(registry));
  }
  const trialFeed = process.argv.includes('--publish-v10');
  const gateFeed = trialFeed || process.argv.includes('--publish-v8');
  const admissionFeed = gateFeed || process.argv.includes('--publish-v7');
  const poolFeed = admissionFeed || process.argv.includes('--publish-v6');
  const publishExtended = process.argv.indexOf(trialFeed ? '--publish-v10' : gateFeed ? '--publish-v8'
    : admissionFeed ? '--publish-v7' : poolFeed ? '--publish-v6' : '--publish-v5');
  if (publishExtended > 0) {
    const output = process.argv[publishExtended + 1];
    if (!output) throw new Error('Usage: tsx src/registry.ts <input> --publish-v5 <output>');
    const apps: unknown = JSON.parse(readFileSync(new URL('../registry/v5-apps.json', import.meta.url), 'utf8'));
    const base = withMcpToolProxies(validateLegacyRegistry(data));
    const v5 = publishedV5Registry(admissionFeed ? { ...base, modelFamilies: bundledModels } : base, apps);
    const pooled = poolFeed ? publishedV6Registry(v5) : v5;
    const feed = projectPublishedRegistry(pooled, adapter => (trialFeed || !adapter.trialOnly)
      && (gateFeed || !requiresV8App(adapter)));
    // A v7 cache upgrades to the v8 feed of the same publication.
    const projected = gateFeed ? validateRegistry({ ...feed, modelFamilies: bundledModels, published: new Date(Date.parse(feed.published) + 1).toISOString() })
      : admissionFeed ? validateRegistry(releasedModelFeed({ ...feed, modelFamilies: bundledModels }))
      : legacyLabels(withoutRecords(releasedModelFeed(feed)), poolFeed);
    writePublication(output, trialFeed ? publishedV10Registry(projected) : projected);
  }
  for (const [flag, project] of [
    ['--publish', publishedV4Registry], ['--publish-v3', publishedV3Registry],
    ['--publish-v2', publishedV2Registry], ['--publish-v1', publishedV1Registry]
  ] as const) {
    const index = process.argv.indexOf(flag);
    if (index < 0) continue;
    const output = process.argv[index + 1];
    if (!output) throw new Error(`Missing output for ${flag}`);
    writePublication(output, validateRegistry(project(withoutRecords(releasedModelFeed(registry)))));
  }
  for (const warning of modelRecordWarnings(bundledModels)) console.warn(`Recheck registry/models.json: ${warning}`);
  console.log('Adapter registry is valid');
}
