import { createHash } from 'node:crypto';
import { MIN_SERVED_CONTEXT, noteLiveOffers, noteServedContext } from '../model-gate.js';
import { diagnosticFetch } from './diagnostic-types.js';
import { readBoundedJson } from './http-transport.js';
import { asRecord } from './plain-object.js';
import { SourceError } from './source-contract.js';
const record = (value: unknown): Record<string, unknown> => asRecord(value) ?? {};

function zeroRates(rate: Record<string, unknown>) {
  return rate.input === 0 && rate.output === 0 && (rate.cache_read ?? 0) === 0 && (rate.cache_write ?? 0) === 0;
}
function free(cost: Record<string, unknown>) {
  return zeroRates(cost)
    && (cost.context_over_200k === undefined || zeroRates(record(cost.context_over_200k)))
    && (cost.tiers === undefined || Array.isArray(cost.tiers) && cost.tiers.every(tier => zeroRates(record(tier))));
}

export async function readOpenCodeCatalog(signal: AbortSignal, fetcher = fetch, purpose: 'coding' | 'signup' = 'coding') {
  // This is the same live catalog that "opencode models opencode --refresh" uses.
  const origin = process.env.OPENCODE_MODELS_URL || 'https://models.opencode.ai';
  const response = await diagnosticFetch(fetcher, 'opencode', 'models')(`${origin.replace(/\/$/, '')}/api.json`, {
    signal, redirect: 'error', cache: 'no-store'
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new SourceError('upstream', 'OpenCode model list is unavailable');
  }
  const provider = record((await readBoundedJson(response, signal, 16 * 1024 * 1024)).opencode);
  const models = Object.fromEntries(Object.entries(record(provider.models)).filter(([id, value]) => {
    const model = record(value);
    const valid = /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(id) && model.id === id && model.status !== 'deprecated'
      && free(record(model.cost));
    if (!valid) return false;
    // The catalog's own context limit wins over the registry record; clear stale readings when omitted.
    const context = record(model.limit).context;
    if (purpose === 'coding') noteServedContext('opencode', id, typeof context === 'number' ? context : undefined);
    return purpose === 'signup' || typeof context !== 'number' || context >= MIN_SERVED_CONTEXT;
  }));
  if (purpose === 'coding') noteLiveOffers('opencode', Object.keys(models));
  if (!Object.keys(models).length) throw new SourceError('upstream', 'OpenCode currently offers no free models');
  return { ...provider, models };
}

export function openCodeApiKeyVersion(key: string): string {
  return createHash('sha256').update(`opencode:api:${key}`).digest('hex');
}
export type OpenCodeCatalog = Awaited<ReturnType<typeof readOpenCodeCatalog>>;
