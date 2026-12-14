import { AsyncLocalStorage } from 'node:async_hooks';

// Model admission by unified numeric score (docs/router.md, "Model gate").
// Each model record carries a single numeric `score` (< 0 rejected, 0 unscored,
// > 0 admitted and ranked descending) plus optional per-route overrides
// (`routeScores`). Automatic routing dispatches only `score > 0` models with at
// least MIN_SERVED_CONTEXT tokens of served context; explicit named requests,
// probes, and setup run outside `dispatchGate` and may use any `score >= 0` model.

export const MIN_SERVED_CONTEXT = 128_000;
// Preserve the Terminal-Bench 4.1 cutoff of 28.5 at a reference score of 38.5.
export const BENCHMARK_SCORE_RATIO = 28.5 / 38.5;
export const QUIZ_PASS_SCORE = 1;
export const SCORE_STALE_DAYS = 60;
// The unversioned Terminal-Bench key is the legacy name for 4.1.
export const LEGACY_BENCHMARK_BOARDS = ['terminal-bench', 'swe-bench-verified'] as const;
export const BENCHMARK_BOARDS = [...LEGACY_BENCHMARK_BOARDS, 'terminal-bench-2.1', 'terminal-bench-4.0'] as const;
export const MODEL_RECORDS_MAX = 100;
const ALIAS_MAX = 200;
const DAY = /^\d{4}-\d\d-\d\d$/;
const ROUTE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const BOARD_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export type BenchmarkBoard = typeof BENCHMARK_BOARDS[number];
export interface ModelContext { tokens: number; url: string; checkedAt: string }
export interface ModelScoreSource {
  board?: string;
  // Raw percentage resolved on a public benchmark board.
  raw?: number;
  // DeepSeek V4.1 Flash percentage on the same board.
  reference?: number;
  url?: string;
  checkedAt: string;
  // Adapter ID where a one-time qualification was recorded.
  route?: string;
}
export interface ModelRecord {
  family: string;
  // < 0 rejected, 0 unscored, > 0 admitted & ranked descending.
  score: number;
  // Optional per-route score overrides (e.g. -1 for gateway-specific breakage).
  routeScores?: Record<string, number>;
  source?: ModelScoreSource;
  context?: ModelContext;
  // Optional explicit provider model IDs (e.g. bespoke single-model aliases).
  aliases?: string[];
  publishers?: string[];
}
export interface ModelEvaluation {
  score: number;
  reason: string;
  record?: ModelRecord;
}

export const httpsUrl = (value: unknown) => {
  if (typeof value !== 'string') return false;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
};
export function exactDayValid(value: unknown): boolean {
  if (typeof value !== 'string' || !DAY.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}
const percent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
const finiteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

// Normalize a public benchmark percentage to the DeepSeek V4.1 Flash = 100 scale.
// Scores below BENCHMARK_SCORE_RATIO of the reference map to -1 (rejected).
export function normalizeBenchmarkScore(raw: number, reference: number): number {
  if (!percent(raw) || !percent(reference) || reference <= 0) return 0;
  if (raw < reference * BENCHMARK_SCORE_RATIO) return -1;
  return Math.round((raw / reference) * 1000) / 10;
}

// Schema errors for the record list, as `index.field: rule` strings. Empty means valid.
export function modelRecordErrors(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MODEL_RECORDS_MAX) return [`records: must be an array of at most ${MODEL_RECORDS_MAX}`];
  const errors: string[] = [];
  const seen = new Set<string>();
  const families = new Set<string>();
  const references = new Map<string, number>();
  value.forEach((row: unknown, index) => {
    const r = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : undefined;
    if (!r) { errors.push(`${index}: must be an object`); return; }
    const key = typeof r.family === 'string' && r.family.length <= ALIAS_MAX ? modelKey(r.family) : '';
    if (!key || families.has(key)) errors.push(`${index}.family: must be a unique non-empty family`);
    else families.add(key);
    if (!finiteNumber(r.score)) errors.push(`${index}.score: must be a finite number`);
    if (r.routeScores !== undefined) {
      const routes = r.routeScores && typeof r.routeScores === 'object' && !Array.isArray(r.routeScores)
        ? r.routeScores as Record<string, unknown> : undefined;
      if (!routes || !Object.keys(routes).length) {
        errors.push(`${index}.routeScores: must be a non-empty map of adapter IDs to numbers`);
      } else {
        for (const [routeId, routeScore] of Object.entries(routes)) {
          if (!ROUTE_ID.test(routeId)) errors.push(`${index}.routeScores.${routeId}: must be a valid adapter ID`);
          if (!finiteNumber(routeScore)) errors.push(`${index}.routeScores.${routeId}: must be a finite number`);
        }
      }
    }
    if (r.aliases !== undefined && (!Array.isArray(r.aliases) || !r.aliases.length)) errors.push(`${index}.aliases: must be a non-empty array`);
    else if (Array.isArray(r.aliases)) for (const alias of r.aliases as unknown[]) {
      if (typeof alias !== 'string' || !alias.trim() || alias.length > ALIAS_MAX || seen.has(alias)) errors.push(`${index}.aliases: ${JSON.stringify(alias)} must be a unique non-empty string`);
      else seen.add(alias);
    }
    if (r.source !== undefined) {
      const s = r.source && typeof r.source === 'object' && !Array.isArray(r.source)
        ? r.source as Record<string, unknown> : undefined;
      if (!s) {
        errors.push(`${index}.source: must be an object`);
      } else {
        if (!exactDayValid(s.checkedAt)) errors.push(`${index}.source.checkedAt: must be a YYYY-MM-DD day`);
        if (s.board !== undefined && (typeof s.board !== 'string' || !BOARD_ID.test(s.board))) {
          errors.push(`${index}.source.board: must be a non-empty board or suite identifier`);
        }
        if (s.raw !== undefined && !percent(s.raw)) errors.push(`${index}.source.raw: must be a percentage`);
        if (s.reference !== undefined && !percent(s.reference)) errors.push(`${index}.source.reference: must be a percentage`);
        if ((s.raw !== undefined) !== (s.reference !== undefined)) {
          errors.push(`${index}.source.reference: raw and reference must be provided together`);
        }
        if (s.url !== undefined && !httpsUrl(s.url)) errors.push(`${index}.source.url: must be the HTTPS source`);
        if (s.route !== undefined && (typeof s.route !== 'string' || !ROUTE_ID.test(s.route))) {
          errors.push(`${index}.source.route: must be a valid adapter ID`);
        }
        if (percent(s.reference) && typeof s.board === 'string' && BENCHMARK_BOARDS.includes(s.board as BenchmarkBoard)) {
          const known = references.get(s.board);
          if (known !== undefined && known !== s.reference) errors.push(`${index}.source.reference: differs from another record on ${s.board}`);
          references.set(s.board, s.reference as number);
        }
        for (const field of Object.keys(s)) {
          if (!['board', 'raw', 'reference', 'url', 'checkedAt', 'route'].includes(field)) {
            errors.push(`${index}.source.${field}: is not a source field`);
          }
        }
      }
    }
    if (r.context !== undefined) {
      const c = r.context && typeof r.context === 'object' ? r.context as Record<string, unknown> : {};
      if (typeof c.tokens !== 'number' || !Number.isSafeInteger(c.tokens) || c.tokens <= 0) errors.push(`${index}.context.tokens: must be a positive integer`);
      if (!httpsUrl(c.url)) errors.push(`${index}.context.url: must be the HTTPS source`);
      if (!exactDayValid(c.checkedAt)) errors.push(`${index}.context.checkedAt: must be a YYYY-MM-DD day`);
    }
    if (r.publishers !== undefined && (!Array.isArray(r.publishers) || !r.publishers.length
      || r.publishers.some(publisher => typeof publisher !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(publisher)))) {
      errors.push(`${index}.publishers: must be a non-empty array of lowercase owner prefixes`);
    }
    for (const field of Object.keys(r)) {
      if (!['family', 'score', 'routeScores', 'source', 'context', 'aliases', 'publishers'].includes(field)) {
        errors.push(`${index}.${field}: is not a model record field`);
      }
    }
  });
  return errors;
}

export function readModelRecords(value: unknown): ModelRecord[] {
  const errors = modelRecordErrors(value);
  if (errors.length) throw new Error(`Invalid model records: ${errors[0]}`);
  return value as ModelRecord[];
}

// Public benchmark scores and context sizes older than SCORE_STALE_DAYS should
// be rechecked. One-time qualification records (without a public benchmark URL)
// are not periodically re-probed.
export function modelRecordWarnings(records: readonly ModelRecord[], now = Date.now()): string[] {
  const limit = SCORE_STALE_DAYS * 24 * 60 * 60 * 1000;
  return records.flatMap(record => {
    const warnings: string[] = [];
    if (record.source?.url && now - Date.parse(record.source.checkedAt) > limit) {
      warnings.push(`${record.family}: source checked ${record.source.checkedAt}, more than ${SCORE_STALE_DAYS} days ago`);
    }
    if (record.context && now - Date.parse(record.context.checkedAt) > limit) {
      warnings.push(`${record.family}: context checked ${record.context.checkedAt}, more than ${SCORE_STALE_DAYS} days ago`);
    }
    return warnings;
  });
}

// Keep the model generation, size and variant in the key. Strip provider
// namespaces and trailing build, offer and gateway labels.
const offerLabels = /(?:-(?:free|eco|economy|tee|batch|starter|gatewayai|(?:20\d{2}-?)?(?:0[1-9]|1[0-2])-?(?:0[1-9]|[12]\d|3[01])))+$/;
export function modelKey(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1).toLowerCase()
    .replace(/_v\d+(?:\.\d+)+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^([a-z][a-z0-9]*)-\1-/, '$1-')
    .replace(offerLabels, '');
}
const ownerOf = (id: string) => id.includes('/') ? id.slice(0, id.lastIndexOf('/')).toLowerCase() : undefined;

export function findModelRecord(model: string, records: readonly ModelRecord[]): ModelRecord | undefined {
  const key = modelKey(model), owner = ownerOf(model);
  if (!key) return undefined;
  const family = records.find(record => modelKey(record.family) === key
    && (!record.publishers || owner === undefined || record.publishers.includes(owner)));
  if (family) return family;
  const exact = records.find(record => record.aliases?.includes(model));
  if (exact) return exact;
  const matches = records.filter(record => record.aliases
    && (!record.publishers || owner === undefined || record.publishers.includes(owner))
    && record.aliases.some(alias => modelKey(alias) === key));
  return matches.length === 1 ? matches[0] : undefined;
}

// Context sizes providers publish in their own model lists, by route and model.
// A provider value wins over the record because a free tier can serve less (or
// more) than the model card says.
// A below-floor reading goes stale after SERVED_CONTEXT_TTL_MS: the model is then
// scored as if its context were unknown (0), so the route gets a dispatch or check
// that reads the provider's list again, and is admitted only if the new limit qualifies.
export const SERVED_CONTEXT_TTL_MS = 60_000;
const servedContexts = new Map<string, { tokens: number; at: number }>();
const liveOffers = new Map<string, string[]>();
const servedKey = (route: string, model: string) => `${route}\n${model}`;
export function servedModelIds(route: string): string[] {
  const prefix = `${route}\n`;
  return [...servedContexts.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
}
export function noteLiveOffers(route: string, models: readonly string[]) {
  const current = [...new Set(models)];
  const keep = new Set(current);
  const prefix = `${route}\n`;
  for (const [key, reading] of servedContexts) {
    // Keep below-floor readings so stale-context recheck still runs; drop obsolete context for removed offers.
    if (key.startsWith(prefix) && !keep.has(key.slice(prefix.length)) && reading.tokens >= MIN_SERVED_CONTEXT) {
      servedContexts.delete(key);
    }
  }
  liveOffers.set(route, current);
}
export function liveOfferIds(route: string): string[] {
  return liveOffers.get(route) ?? servedModelIds(route);
}
export function noteServedContext(route: string, model: string, tokens: number | undefined) {
  if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) {
    servedContexts.set(servedKey(route, model), { tokens, at: Date.now() });
  } else {
    servedContexts.delete(servedKey(route, model));
  }
}
// The provider's published limit; `stale` marks a below-floor reading old enough to recheck.
export function servedContextReading(route: string, model: string): { tokens: number; stale: boolean } | undefined {
  const reading = servedContexts.get(servedKey(route, model));
  return reading && { tokens: reading.tokens, stale: reading.tokens < MIN_SERVED_CONTEXT && Date.now() - reading.at >= SERVED_CONTEXT_TTL_MS };
}
export function servedContext(route: string, model: string): number | undefined {
  const reading = servedContextReading(route, model);
  return reading && !reading.stale ? reading.tokens : undefined;
}
export function forgetServedContexts() { servedContexts.clear(); liveOffers.clear(); }

function rawRecordScore(routeId: string | undefined, record: ModelRecord | undefined): number {
  if (!record) return 0;
  if (routeId && record.routeScores && Object.hasOwn(record.routeScores, routeId)) {
    return record.routeScores[routeId]!;
  }
  return record.score;
}

export function effectiveModelScore(
  routeId: string | undefined,
  model: string,
  records: readonly ModelRecord[],
  served?: number,
  contextUnknown = false
): number {
  const record = findModelRecord(model, records);
  const baseScore = rawRecordScore(routeId, record);
  if (baseScore < 0) return baseScore;
  const context = contextUnknown ? undefined : served ?? record?.context?.tokens;
  if (context !== undefined && context < MIN_SERVED_CONTEXT) return -1;
  if (baseScore === 0 || context === undefined) return 0;
  return baseScore;
}

export function evaluateModel(
  routeId: string | undefined,
  model: string,
  records: readonly ModelRecord[],
  served?: number,
  contextUnknown = false
): ModelEvaluation {
  const record = findModelRecord(model, records);
  const baseScore = rawRecordScore(routeId, record);
  const withRecord = (evaluation: Omit<ModelEvaluation, 'record'>): ModelEvaluation => record ? { ...evaluation, record } : evaluation;
  if (baseScore < 0) {
    const routeOverride = Boolean(routeId && record?.routeScores && Object.hasOwn(record.routeScores, routeId));
    const detail = routeOverride
      ? `rejected on ${routeId} (score ${baseScore})`
      : record?.source?.board && record.source.raw !== undefined && record.source.reference !== undefined
        ? `${record.source.board} ${record.source.raw} (DeepSeek V4.1 Flash ${record.source.reference}; score ${baseScore})`
        : record?.source?.board
          ? `rejected (${record.source.board}; score ${baseScore})`
          : `rejected (score ${baseScore})`;
    return withRecord({ score: baseScore, reason: detail });
  }
  const context = contextUnknown ? undefined : served ?? record?.context?.tokens;
  if (context !== undefined && context < MIN_SERVED_CONTEXT) {
    return withRecord({ score: -1, reason: `serves ${context} tokens of context; needs ${MIN_SERVED_CONTEXT}` });
  }
  if (baseScore === 0) return withRecord({ score: 0, reason: 'unscored (score 0)' });
  if (context === undefined) return withRecord({ score: 0, reason: 'served context unknown' });
  const detail = record?.source?.board && record.source.raw !== undefined && record.source.reference !== undefined
    ? `score ${baseScore} (${record.source.board} ${record.source.raw}/${record.source.reference})`
    : record?.source?.board
      ? `score ${baseScore} (${record.source.board})`
      : `score ${baseScore}`;
  return withRecord({ score: baseScore, reason: detail });
}

// Gate for an automatic dispatch. Automatic routing runs inside `dispatchGate`
// and serves only models with `effectiveModelScore > 0`. Explicit named
// requests, probes, and setup run outside `dispatchGate` and may use any
// non-rejected model (`score >= 0`).
export interface DispatchGateContext {
  automatic: true;
}
export const dispatchGate = new AsyncLocalStorage<DispatchGateContext>();

export const ADMISSION_REASON_MAX = 400;
export function describeRouteAdmission(
  evaluations: readonly { model: string; evaluation: ModelEvaluation }[]
): { score: number; reason: string } | undefined {
  const admitted = evaluations.filter(entry => entry.evaluation.score > 0)
    .sort((a, b) => b.evaluation.score - a.evaluation.score);
  const unscored = evaluations.filter(entry => entry.evaluation.score === 0);
  if (!admitted.length && !unscored.length) return undefined;
  const format = (entries: readonly { model: string; evaluation: ModelEvaluation }[]) =>
    entries.map(entry => entries.length === 1 ? entry.evaluation.reason : `${entry.model}: ${entry.evaluation.reason}`).join('; ');
  const truncate = (text: string) => text.length > ADMISSION_REASON_MAX ? `${text.slice(0, ADMISSION_REASON_MAX - 1)}…` : text;
  if (admitted.length) {
    return { score: admitted[0]!.evaluation.score, reason: truncate(format(admitted)) };
  }
  return { score: 0, reason: truncate(`skipped in automatic routing (${format(unscored)})`) };
}
