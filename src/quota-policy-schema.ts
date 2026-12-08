const refills = ['rolling', 'account-window', 'daily', 'utc-daily', 'monday', 'monthly', 'utc-monthly', 'earned', 'provider-reported', 'unpublished', 'disabled'] as const;
const units = ['requests', 'tokens', 'credits', 'PT'] as const;
const periods = ['minute', 'hour', 'day', 'month'] as const;
const scopes = ['account', 'workspace', 'ip', 'free projects'] as const;
const tokenScopes = ['input', 'combined'] as const;

export interface QuotaPolicy {
  refill: typeof refills[number];
  limits?: readonly {
    amount: number;
    unit: typeof units[number];
    period: typeof periods[number];
    scope: typeof scopes[number];
    tokenScope?: typeof tokenScopes[number];
  }[];
  detail: string;
  documentation: string;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

export function isQuotaPolicy(value: unknown): value is QuotaPolicy {
  const policy = record(value);
  if (!policy || Object.keys(policy).some(key => !['refill', 'limits', 'detail', 'documentation'].includes(key))
    || !refills.includes(policy.refill as never) || typeof policy.detail !== 'string'
    || !policy.detail.trim() || policy.detail.length > 1500 || /[\x00-\x1f\x7f]/u.test(policy.detail)
    || typeof policy.documentation !== 'string' || policy.documentation.length > 300
    || !/^https:\/\/[^\s]+$/u.test(policy.documentation)) return false;
  try {
    const url = new URL(policy.documentation);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
  } catch { return false; }
  return policy.limits === undefined || Array.isArray(policy.limits) && policy.limits.length <= 16 && policy.limits.every(value => {
    const limit = record(value);
    return limit && Object.keys(limit).every(key => ['amount', 'unit', 'period', 'scope', 'tokenScope'].includes(key))
      && typeof limit.amount === 'number' && Number.isFinite(limit.amount) && limit.amount > 0
      && units.includes(limit.unit as never) && periods.includes(limit.period as never) && scopes.includes(limit.scope as never)
      && (limit.tokenScope === undefined || limit.unit === 'tokens' && tokenScopes.includes(limit.tokenScope as never));
  });
}
