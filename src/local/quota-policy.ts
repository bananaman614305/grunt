import { isDeclarativeAppAdapter } from '../registry.js';
import type { Adapter, Registry } from '../registry.js';

// Waits at or below this threshold are treated as short transient rate limits (HTTP 429).
// Longer waits or pools with zero recoverable routes fail fast as global exhaustion (HTTP 402).
export const TRANSIENT_RETRY_WINDOW_SECONDS = 60;

type Refill = 'rolling' | 'account-window' | 'daily' | 'utc-daily' | 'monday' | 'monthly' | 'utc-monthly' | 'earned' | 'provider-reported' | 'unpublished' | 'disabled';
type QuotaLimit = {
  amount: number;
  unit: 'requests' | 'tokens' | 'credits' | 'PT';
  period: 'minute' | 'hour' | 'day' | 'month';
  scope: 'account' | 'workspace' | 'ip' | 'free projects';
  tokenScope?: 'input' | 'combined';
};
interface QuotaPolicy {
  refill: Refill;
  limits?: readonly QuotaLimit[];
  detail: string;
  documentation: string;
}

// Public policy for the exact free route. Numeric limits describe documented
// scopes, not a local counter or a promise about live upstream capacity.
const kiloFreeLimit = { amount: 200, unit: 'requests', period: 'hour', scope: 'ip' } as const;
const policies: Readonly<Record<string, QuotaPolicy>> = {
  freepi: { refill: 'utc-daily', detail: 'The account-specific daily free allowance renews at the authenticated refill_at time. Amounts vary by account and may be promotional. Every paid, earned and bonus wallet must be verified empty before and after each request. One account request is admitted at a time; no automatic purchase is made. Public reviewed requests and explicit trace-sale consent are required.', documentation: 'https://freepi.ai/docs/models-and-limits' },
  opencode: { refill: 'unpublished', detail: 'Free models are promotional and change independently. The rotation tracks cooldowns per model. OpenCode lists GLM-5.3-Flash Free as retired on November 18, 2026.',
    documentation: 'https://opencode.ai/docs/console/models/' },
  kilo: { refill: 'provider-reported', limits: [kiloFreeLimit],
    detail: 'The free gateway limit is shared by IP. Upstreams can throttle independently. Kilo does not publish an exact reset clock.',
    documentation: 'https://kilo.ai/docs/gateway/usage-and-billing' },
  zro: { refill: 'daily', detail: 'DeepSeek free usage resets daily. The public policy does not give the hour or allowance size. An HTTP 402 can also be a per-key spending cap.',
    documentation: 'https://zro.moonmath.ai/' },
  tokenharbor: { refill: 'account-window', limits: [{ amount: 60, unit: 'requests', period: 'minute', scope: 'account' },
    { amount: 1800, unit: 'requests', period: 'hour', scope: 'account' }, { amount: 100, unit: 'requests', period: 'minute', scope: 'ip' },
    { amount: 3000, unit: 'requests', period: 'hour', scope: 'ip' }], detail: 'The free allowance runs in account-specific seven-day windows. Grunt reads the current start and reset from the allowance API.',
    documentation: 'https://status.tokenharbor.ai/docs/api/allowance' },
  runcrate: { refill: 'monday', detail: 'The workspace’s weekly free allowance renews each Monday. The API keys page shows current usage and exact resets for the workspace.',
    documentation: 'https://www.runcrate.ai/inference/free' },
  'mistral-vibe': { refill: 'unpublished', detail: 'Vibe CLI limits depend on the account plan. The provider does not publish a fixed free CLI quota or reset for this route.',
    documentation: 'https://docs.mistral.ai/vibe/code/cli/install-setup' },
  omi: { refill: 'rolling', detail: 'Omi CLI Free ($0/mo) enforces rolling 5-hour and weekly usage windows with no fixed published token or request cap. The CLI reports remaining usage and reset timing when a window is exhausted.',
    documentation: 'https://cli.builditomi.com/' },
  copilot: { refill: 'utc-monthly', detail: 'GitHub Copilot Free ($0/mo, no credit card) includes a monthly allowance for Copilot chat and CLI requests, resetting monthly. Exact CLI request caps depend on the model multiplier.',
    documentation: 'https://docs.github.com/en/copilot/get-started/plans#github-copilot-free' },
  hermes: { refill: 'provider-reported', detail: 'Nous Portal free-tier models (explicit :free IDs such as upstage/solar-mini-4-5:free at $0/token) enforce adaptive fair-share rate limits with Retry-After delays.',
    documentation: 'https://portal.nousresearch.com/models' },
  livekit: { refill: 'monthly', limits: [{ amount: 100, unit: 'requests', period: 'minute', scope: 'free projects' },
    { amount: 600000, unit: 'tokens', period: 'minute', scope: 'free projects' }], detail: 'Build allowances reset on the first day of the month. Inference rate limits use sliding 60-second windows shared across the account’s free projects.',
    documentation: 'https://docs.livekit.io/deploy/admin/quotas-and-limits/' },
  pollinations: { refill: 'earned', detail: 'This route requires a Quest Pollen balance and an eligible zero-price model. The free balance is earned through quests and events. No automatic refill or account-wide request cap is published for the route.',
    documentation: 'https://gen.pollinations.ai/docs' },
  beatapi: { refill: 'rolling', limits: [{ amount: 1, unit: 'requests', period: 'minute', scope: 'account' }],
    detail: 'Before a top-up, the successful-request limit is shared across the free models on the account. Grunt shares this cooldown across its BeatAPI rotation.',
    documentation: 'https://docs.beatapi.io/free-models' },
  perch: { refill: 'utc-monthly', limits: [{ amount: 20000, unit: 'PT', period: 'month', scope: 'account' }],
    detail: 'The Starter plan renews at the start of the UTC calendar month. The free CLI route shares the Starter allowance with Perch’s other clients.',
    documentation: 'https://www.perchai.app/faq' },
  nous: { refill: 'provider-reported', detail: 'The free Hermes plan has standard rate limits. The gateway can report a recovery time; advertised daily, weekly and monthly included usage applies to paid plans.',
    documentation: 'https://portal.nousresearch.com/' },
  kenari: { refill: 'utc-daily', limits: [{ amount: 5, unit: 'requests', period: 'minute', scope: 'account' },
    { amount: 50, unit: 'requests', period: 'day', scope: 'account' }],
    detail: 'These are the published new-account defaults. Model overrides and account tier can differ. The successful daily quota renews at 00:00 UTC.',
    documentation: 'https://kenari.id/en/docs/rate-limits' },
  'aperture-ai': { refill: 'utc-daily', limits: [{ amount: 200, unit: 'requests', period: 'day', scope: 'account' }, { amount: 20, unit: 'requests', period: 'minute', scope: 'account' }],
    detail: 'Free requests reset at 00:00 UTC. The exact :free alias requires no credits and never falls back to paid models. Named daily_quota_exceeded errors use the published reset; generic or upstream throttles retain explicit provider retry signals without being treated as daily exhaustion. TPM and concurrency are unpublished.', documentation: 'https://www.aperture-ai.run/developers/docs.html' },
  darus: { refill: 'utc-daily', limits: [{ amount: 10000000, unit: 'tokens', period: 'day', scope: 'account' }, { amount: 25, unit: 'requests', period: 'minute', scope: 'account' }],
    detail: 'Free tier resets at 00:00 UTC (07:00 WIB), with one concurrent request. Grunt requires the exact -FREE model and live protectBalance=true; it stops rather than spending wallet funds. TPM is unpublished.', documentation: 'https://gtw.ai.id/dokumentasi' },
  fikra: { refill: 'provider-reported', limits: [{ amount: 1000, unit: 'requests', period: 'minute', scope: 'account' }, { amount: 100000, unit: 'requests', period: 'day', scope: 'account' }],
    detail: 'Temporary shared free window, not recurring tokens. The live gate can expire earlier than the public November 25 date or close when its shared budget is exhausted. No TPM/TPD cap is advertised for the exact free alias.', documentation: 'https://fikraapi.co.ke/free-deepseek-api' },
  openference: { refill: 'provider-reported', detail: 'Temporary DeepSeek free alias through December 31, 2026 UTC. Numeric daily and concurrency allowances are unpublished. Daily exhaustion reports resets_at; concurrent-request limits clear when a request finishes. No paid fallback.', documentation: 'https://openference.com/free-ai-api' },
  crowllm: { refill: 'provider-reported', detail: 'The pinned GLM free route has zero model pricing in the live catalog. Request caps and reset schedules are unpublished. Welcome account credit is separate and is not used by this route.',
    documentation: 'https://crowllm.com/models/glm-5.3-flash:free' },
  goedel: { refill: 'utc-daily', limits: [{ amount: 600000, unit: 'tokens', period: 'day', scope: 'account', tokenScope: 'input' },
    { amount: 150000, unit: 'tokens', period: 'day', scope: 'account' }],
    detail: 'Separate daily allowances are 600,000 uncached input tokens and 150,000 output tokens. They reset at 00:00 UTC. The free key also has a 100,000 uncached input token per minute refill rate and two concurrent requests.',
    documentation: 'https://inference.goedelmachines.com/docs' },
  millionseek: { refill: 'utc-daily', limits: [{ amount: 100000000, unit: 'tokens', period: 'day', scope: 'account' }],
    detail: '100M combined input/output tokens renew at 00:00 UTC, with five concurrent requests. Temporary bonus tokens are not the recurring allowance. The exact free alias has the owner-approved 198K usable input exception. No paid model or wallet fallback.',
    documentation: 'https://100milionseek.top/docs' },
  ifm: { refill: 'utc-daily', limits: [{ amount: 10000000, unit: 'tokens', period: 'day', scope: 'account' }],
    detail: 'IFM documents 10M combined prompt and completion tokens per API key per day, renewing at 00:00 UTC; the cap alone does not prove the route is free. Past it IFM returns 429 with Retry-After. Unpublished per-minute guards also exist, and live responses carried larger and differently named daily counters than the documentation, a mismatch Grunt has not reconciled. Grunt treats HTTP 402 as a stop, never as a quota.',
    documentation: 'https://docs.ifm.ai/docs/limits.md' },
  cloudflare: { refill: 'utc-daily', limits: [{ amount: 300, unit: 'requests', period: 'minute', scope: 'account' }],
    detail: 'Workers Free includes 10,000 Neurons a day for the account, reset at 00:00 UTC; Workers AI then answers HTTP 429 code 3036 until the reset. One call of about 400 input and 120 output tokens with a small image used about 7 Neurons. Grunt does not check the account plan, and Workers Paid bills usage past the allocation.',
    documentation: 'https://developers.cloudflare.com/workers-ai/platform/pricing/' },
  gemini: { refill: 'daily',
    detail: 'Free Tier limits are per project and model. The daily request quota renews at midnight Pacific time. AI Studio shows the active project limits.',
    documentation: 'https://aistudio.google.com/docs/rate-limits' },
  numes: { refill: 'provider-reported', detail: 'Free routes have separate limits. A Numes traffic cap includes Retry-After. An upstream 429 without it signals congestion without a published reset.',
    documentation: 'https://numes.ai/docs/routing/fallbacks' },
  'antseed-vikey': { refill: 'provider-reported', detail: 'The pinned seller controls the sliding free window and its buyer/IP limits. The Antseed buyer can return the remaining wait when a window is exhausted.',
    documentation: 'https://antseed.com/docs/staked-free-tier/' },
  'reflection-beam': { refill: 'provider-reported', limits: [kiloFreeLimit],
    detail: 'Shares Kilo’s free gateway IP limit. Reflection’s upstream beta can also throttle, with no published exact reset.',
    documentation: 'https://kilo.ai/docs/gateway/usage-and-billing' },
  nvidia: { refill: 'provider-reported', detail: 'NVIDIA lists a free endpoint. The exact quota depends on the active entitlement.',
    documentation: 'https://build.nvidia.com/deepseek-ai/deepseek-v4.1-flash/build' },
  apinex: { refill: 'disabled', detail: 'The recurring free offer was retired from Grunt routing.', documentation: 'https://apinex.ai/' },
  exaone: { refill: 'provider-reported',
    detail: 'EXAONE enforces per-second, per-minute, and per-day request limits reported via x-{window}-rate-limit and x-{window}-rate-limit-remaining headers, with optional retry-after headers on HTTP 429. Opting into training-data analysis raises the daily allowance but is not required.',
    documentation: 'https://docs.exaone.ai/en/docs/rate-limits' },
  inferall: { refill: 'utc-daily', limits: [{ amount: 25, unit: 'requests', period: 'day', scope: 'account' }],
    detail: 'Unpaid accounts get 25 successful free open-model calls per day across all keys and models, resetting at 00:00 UTC. An HTTP 402 can also describe a billing restriction.',
    documentation: 'https://inferall.ai/docs/rate-limits' },
  anyapi: { refill: 'utc-daily', limits: [{ amount: 100000, unit: 'tokens', period: 'day', scope: 'account' }],
    detail: 'The Free plan includes 100,000 anyTokens per day, resetting at 00:00 UTC. Per-minute caps are unpublished.',
    documentation: 'https://anyapi.ai/terms-of-service' },
  orcarouter: { refill: 'provider-reported',
    detail: 'Models ending in -free are priced at $0 in /v1/models and never bill a wallet, subject to free-tier rate limits and GitHub-verified account access. Per-model free capacity limits return HTTP 429 with Retry-After.',
    documentation: 'https://docs.orcarouter.ai/routing/free-models' },
  opper: { refill: 'daily', limits: [{ amount: 50, unit: 'requests', period: 'day', scope: 'account' }],
    detail: 'Free accounts need no card. Free models are limited to 10 requests per minute each and 50 requests per day in total, per the Opper billing page. Zero-priced premium routes return HTTP 402 plan_required until a card is added. Exact reset time is unpublished.',
    documentation: 'https://docs.opper.ai/overview/quickstart' },
  zai: { refill: 'provider-reported',
    detail: 'Routes listed as Free on the Z.ai pricing page carry no published quota or end date. Congestion returns HTTP 429 code 1305 and exhausted or unavailable balance returns HTTP 429 code 1113, with no published reset.',
    documentation: 'https://docs.z.ai/guides/overview/pricing' },
};

export function providerQuotaPolicy(id: string): QuotaPolicy | undefined {
  return Object.hasOwn(policies, id) ? policies[id] : undefined;
}

// Default for a registry CLI app without its own entry: no published schedule, and the
// route pauses when the CLI reports that its allowance is used up.
export function declarativeAppQuotaPolicy(adapter: Adapter | undefined): QuotaPolicy | undefined {
  if (!isDeclarativeAppAdapter(adapter)) return undefined;
  const name = adapter.declarativeApp.name ?? adapter.id;
  return {
    refill: 'unpublished',
    detail: `Grunt has no published quota schedule for ${name}. The route pauses when the CLI reports that its free allowance is used up.`,
    documentation: adapter.signup?.startsWith('https://') ? adapter.signup : adapter.declarativeApp.policyUrl
  };
}

export function quotaPolicyFor(id: string, registry?: Pick<Registry, 'adapters'>): QuotaPolicy | undefined {
  return providerQuotaPolicy(id) ?? declarativeAppQuotaPolicy(registry?.adapters.find(adapter => adapter.id === id));
}

// Accepts a quota policy reported by a local daemon in the default app shape.
export function reportedAppQuotaPolicy(value: unknown): QuotaPolicy | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { refill, detail, documentation, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || refill !== 'unpublished' || typeof detail !== 'string' || detail.length > 500
    || typeof documentation !== 'string' || !/^https:\/\/[^\s]{1,300}$/.test(documentation)) return undefined;
  return { refill, detail, documentation };
}

export function scheduledQuotaRefill(id: string, now = Date.now()): number | undefined {
  const refill = providerQuotaPolicy(id)?.refill;
  const date = new Date(now);
  const next = refill === 'utc-daily' ? date.setUTCHours(24, 0, 0, 0)
    : refill === 'utc-monthly' ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) : NaN;
  return Number.isFinite(next) ? next : undefined;
}

// Call only after the adapter identifies exhaustion of the named allowance.
export function calendarQuotaDelay(id: string, now = Date.now()): number | undefined {
  const reset = scheduledQuotaRefill(id, now);
  return reset === undefined ? undefined : Math.ceil((reset - now) / 1000);
}

const dailyExhaustionCodes: Readonly<Record<string, string>> = {
  anyapi: 'free_daily_limit',
  'aperture-ai': 'daily_quota_exceeded'
};

export function dailyQuotaErrorDelay(id: string, code: unknown, type: unknown, now: number) {
  if (!Object.hasOwn(dailyExhaustionCodes, id)) return;
  const marker = dailyExhaustionCodes[id];
  if (code === marker || type === marker) return calendarQuotaDelay(id, now);
}

export interface SellerQuota {
  windowSeconds: number;
  perAddress?: number;
  perIp?: number;
}

export function sellerQuota(value: unknown): SellerQuota | undefined {
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  const natural = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max;
  if (!natural(row.windowSeconds, 31 * 86400)) return;
  const perAddress = natural(row.perAddress, 10_000_000) ? row.perAddress : undefined;
  const perIp = natural(row.perIp, 10_000_000) ? row.perIp : undefined;
  if (perAddress || perIp) return { windowSeconds: row.windowSeconds, ...(perAddress ? { perAddress } : {}), ...(perIp ? { perIp } : {}) };
}

export interface ObservedQuota {
  unit: 'tokens' | 'credits' | 'requests' | 'usd';
  remaining: number;
  limit?: number;
  used?: number;
  observedAt: number;
  source: 'provider_header' | 'provider_api';
}

const observedUnits = new Set<ObservedQuota['unit']>(['tokens', 'credits', 'requests', 'usd']);
const observedSources = new Set<ObservedQuota['source']>(['provider_header', 'provider_api']);

// Below this fraction of observed remaining quota (when limit > 0), a route is considered
// near-depleted: it no longer counts toward the warm reserve and triggers proactive signup.
export const LOW_QUOTA_RATIO = 0.2;

export function isQuotaLow(observed: ObservedQuota | undefined, ratio = LOW_QUOTA_RATIO): boolean {
  if (!observed) return false;
  if (observed.limit !== undefined) {
    return Number.isFinite(observed.limit) && observed.limit > 0 && observed.remaining / observed.limit < ratio;
  }
  return observed.remaining <= 0;
}

export function observedQuota(value: unknown): ObservedQuota | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e15;
  if (typeof row.unit !== 'string' || !observedUnits.has(row.unit as ObservedQuota['unit'])) return;
  if (typeof row.source !== 'string' || !observedSources.has(row.source as ObservedQuota['source'])) return;
  if (!amount(row.remaining)) return;
  if (typeof row.observedAt !== 'number' || !Number.isSafeInteger(row.observedAt) || row.observedAt <= 0 || row.observedAt > 8640000000000000) return;
  const limit = amount(row.limit) ? row.limit : undefined;
  const used = amount(row.used) ? row.used : undefined;
  if (row.limit !== undefined && limit === undefined) return;
  if (row.used !== undefined && used === undefined) return;
  return {
    unit: row.unit as ObservedQuota['unit'],
    remaining: row.remaining,
    ...(limit === undefined ? {} : { limit }),
    ...(used === undefined ? {} : { used }),
    observedAt: row.observedAt,
    source: row.source as ObservedQuota['source']
  };
}
