// The longest provider retry delay the parsers accept. Routing honors any accepted delay as sent.
export const MAX_QUOTA_DELAY_SECONDS = 31 * 86400;
const maxDelaySeconds = MAX_QUOTA_DELAY_SECONDS;

export function quotaSeconds(value: unknown): number | undefined {
  const seconds = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= maxDelaySeconds ? Math.max(1, Math.ceil(seconds)) : undefined;
}

export function quotaRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return;
  // Do not fall through to Date.parse for malformed or oversized numeric delays.
  return /^\d+(?:\.\d+)?$/.test(value) ? quotaSeconds(value) : quotaSeconds(Math.max(0, (Date.parse(value) - now) / 1000));
}

// Retry-After is authoritative. A gateway's reset header can describe a
// different bucket when there is still capacity in that bucket.
export function httpRetryDelay(headers: Headers, status: number, now = Date.now()): number | undefined {
  const milliseconds = headers.get('retry-after-ms');
  const retry = quotaRetryAfter(headers.get('retry-after'), now)
    ?? (milliseconds !== null && /^\d+$/.test(milliseconds) ? quotaSeconds(Number(milliseconds) / 1000) : undefined);
  if (retry !== undefined || status !== 429) return retry;

  const reset = (value: string | null) => {
    if (value === null) return;
    if (/^\d+(?:\.\d+)?$/.test(value)) {
      const amount = Number(value);
      return amount >= 1e9 ? resetAtDelay(amount, now) : quotaSeconds(amount);
    }
    if (!/^(?:\d+(?:\.\d+)?(?:ms|[dhms]))+$/.test(value)) return;
    const units = { d: 86400, h: 3600, m: 60, s: 1, ms: 0.001 } as const;
    return quotaSeconds([...value.matchAll(/(\d+(?:\.\d+)?)(ms|[dhms])/g)]
      .reduce((seconds, part) => seconds + Number(part[1]) * units[part[2] as keyof typeof units], 0));
  };
  const buckets = [
    ['ratelimit-reset', 'ratelimit-remaining'],
    ['x-ratelimit-reset', 'x-ratelimit-remaining'],
    ['x-ratelimit-reset-requests', 'x-ratelimit-remaining-requests'],
    ['x-ratelimit-reset-tokens', 'x-ratelimit-remaining-tokens']
  ] as const;
  return Math.max(0, ...buckets.map(([deadline, remaining]) => Number(headers.get(remaining)) > 0 ? 0 : reset(headers.get(deadline)) ?? 0)) || undefined;
}

export function quotaObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// Only documented quota fields may inform timing. Do not trust error prose or
// retain the provider response. Large error pages must not delay failover.
export async function readQuotaError(response: Response) {
  const body = response.body;
  if (!body) return {};
  const maxBytes = 8192;
  const reader = body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Quota metadata timed out')), 1000);
  });
  try {
    while (size <= maxBytes) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk.done) {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          const value: unknown = JSON.parse(text);
          return response.status === 402 && typeof value === 'string' ? { message: value } : quotaObject(value);
        } catch {
          // Some billing gates return plain text. Keep it only for classification.
          return response.status === 402 ? { message: text } : {};
        }
      }
      size += chunk.value.length;
      if (size <= maxBytes) chunks.push(chunk.value);
    }
  } catch { /* A failed body read can still carry Retry-After. */ }
  finally { clearTimeout(timer); void reader.cancel().catch(() => {}); reader.releaseLock(); }
  return {};
}

const resetAtDelay = (value: unknown, now: number) => {
  const epoch = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(epoch)) return quotaSeconds(epoch - now / 1000);
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return;
  return quotaSeconds((Date.parse(value) - now) / 1000);
};

export function quotaBodyDelay(body: Record<string, unknown>, now = Date.now()): number | undefined {
  let delay = 0;
  for (const scope of [body, quotaObject(body.error)]) delay = Math.max(delay, quotaSeconds(scope.resets_in_seconds) ?? 0,
    quotaSeconds(scope.retry_after) ?? 0, quotaSeconds(scope.retry_after_s) ?? 0, quotaSeconds(scope.retry_after_seconds) ?? 0,
    resetAtDelay(scope.resets_at, now) ?? 0, resetAtDelay(scope.reset_at, now) ?? 0);
  return delay || undefined;
}

export function upstreamBusyDelay(headers: Headers, body: Record<string, unknown>, now = Date.now()): number | undefined {
  const error = [quotaObject(body.error), body].find(scope => scope.code === 'upstream_busy');
  if (error) return httpRetryDelay(headers, 503, now) ?? quotaSeconds(error.retry_after_s) ?? quotaSeconds(body.retry_after_s);
}

export function nousQuotaDelay(headers: Headers, body: Record<string, unknown>, now = Date.now()): number | undefined {
  return Math.max(quotaRetryAfter(headers.get('Retry-After'), now) ?? 0,
    quotaSeconds(headers.get('x-ratelimit-reset-requests-1h')) ?? 0, quotaSeconds(headers.get('x-ratelimit-reset-requests')) ?? 0,
    quotaBodyDelay(body, now) ?? 0) || undefined;
}
