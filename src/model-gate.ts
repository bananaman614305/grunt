import { AsyncLocalStorage } from 'node:async_hooks';

// Model admission by measured quality (docs/router.md, "Model gate").
// Vanilla automatic routing admits only models scored by a public coding
// leaderboard at or above BENCHMARK_SCORE_RATIO of DeepSeek V4.1 Flash with at
// least MIN_SERVED_CONTEXT tokens of served context. Setting
// GRUNT_EXPERIMENTAL_MODELS=1 also admits unbenchmarked/trial models while
// keeping rejected models blocked and explicit named requests unaffected.

export const MIN_SERVED_CONTEXT = 128_000;
// Preserve the Terminal-Bench 4.1 cutoff of 28.5 at a reference score of 38.5.
const BENCHMARK_SCORE_RATIO = 28.5 / 38.5;
export const SCORE_STALE_DAYS = 60;
// The unversioned Terminal-Bench key is the legacy name for 4.1.
export const LEGACY_BENCHMARK_BOARDS = ['terminal-bench', 'swe-bench-verified'] as const;
export const BENCHMARK_BOARDS = [...LEGACY_BENCHMARK_BOARDS, 'terminal-bench-2.1', 'terminal-bench-4.0'] as const;
export const MODEL_RECORDS_MAX = 100;
const ALIAS_MAX = 200;
const DAY = /^\d{4}-\d\d-\d\d$/;

export type BenchmarkBoard = typeof BENCHMARK_BOARDS[number];
export interface ModelBenchmark {
  board: BenchmarkBoard;
  // Percent resolved on the board.
  score: number;
  // DeepSeek V4.1 Flash on the same board.
  reference: number;
  url: string;
  checkedAt: string;
}
export const COMPETENCY_VERDICTS = ['pass', 'fail'] as const;
export type CompetencyVerdict = typeof COMPETENCY_VERDICTS[number];
export interface ModelCompetency {
  suite: string;
  verdict: CompetencyVerdict;
  checkedAt: string;
  route?: string;
}
export interface ModelContext { tokens: number; url: string; checkedAt: string }
export interface ModelRecord {
  family: string;
  // Older feeds carry these fields. Current benchmark rows use only family.
  aliases?: string[];
  publishers?: string[];
  benchmark?: ModelBenchmark;
  context?: ModelContext;
  competency?: ModelCompetency;
}
export type ModelGrade = 'admitted' | 'trial' | 'rejected';
export interface ModelVerdict { grade: ModelGrade; reason: string; record?: ModelRecord }

const httpsUrl = (value: unknown) => {
  try { return typeof value === 'string' && new URL(value).protocol === 'https:'; } catch { return false; }
};
const day = (value: unknown) => typeof value === 'string' && DAY.test(value) && Number.isFinite(Date.parse(value));
const percent = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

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
    if (r.aliases !== undefined && (!Array.isArray(r.aliases) || !r.aliases.length)) errors.push(`${index}.aliases: must be a non-empty array`);
    else if (Array.isArray(r.aliases)) for (const alias of r.aliases as unknown[]) {
      if (typeof alias !== 'string' || !alias.trim() || alias.length > ALIAS_MAX || seen.has(alias)) errors.push(`${index}.aliases: ${JSON.stringify(alias)} must be a unique non-empty string`);
      else seen.add(alias);
    }
    if (r.benchmark !== undefined) {
      const b = r.benchmark && typeof r.benchmark === 'object' ? r.benchmark as Record<string, unknown> : {};
      if (!BENCHMARK_BOARDS.includes(b.board as BenchmarkBoard)) errors.push(`${index}.benchmark.board: must be one of ${BENCHMARK_BOARDS.join(', ')}`);
      if (!percent(b.score)) errors.push(`${index}.benchmark.score: must be a percentage`);
      if (!percent(b.reference)) errors.push(`${index}.benchmark.reference: must be the DeepSeek V4.1 Flash score on the same board`);
      if (!httpsUrl(b.url)) errors.push(`${index}.benchmark.url: must be the HTTPS source`);
      if (!day(b.checkedAt)) errors.push(`${index}.benchmark.checkedAt: must be a YYYY-MM-DD day`);
      if (percent(b.reference) && typeof b.board === 'string') {
        const known = references.get(b.board);
        if (known !== undefined && known !== b.reference) errors.push(`${index}.benchmark.reference: differs from another record on ${b.board}`);
        references.set(b.board, b.reference as number);
      }
    }
    if (r.context !== undefined) {
      const c = r.context && typeof r.context === 'object' ? r.context as Record<string, unknown> : {};
      if (typeof c.tokens !== 'number' || !Number.isSafeInteger(c.tokens) || c.tokens <= 0) errors.push(`${index}.context.tokens: must be a positive integer`);
      if (!httpsUrl(c.url)) errors.push(`${index}.context.url: must be the HTTPS source`);
      if (!day(c.checkedAt)) errors.push(`${index}.context.checkedAt: must be a YYYY-MM-DD day`);
    }
    if (r.competency !== undefined) {
      const comp = r.competency && typeof r.competency === 'object' && !Array.isArray(r.competency)
        ? r.competency as Record<string, unknown> : undefined;
      if (!comp) {
        errors.push(`${index}.competency: must be an object`);
      } else {
        if (typeof comp.suite !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(comp.suite)) {
          errors.push(`${index}.competency.suite: must be a non-empty suite identifier`);
        }
        if (!COMPETENCY_VERDICTS.includes(comp.verdict as CompetencyVerdict)) {
          errors.push(`${index}.competency.verdict: must be one of ${COMPETENCY_VERDICTS.join(', ')}`);
        }
        if (!day(comp.checkedAt)) {
          errors.push(`${index}.competency.checkedAt: must be a YYYY-MM-DD day`);
        }
        if (comp.route !== undefined && (typeof comp.route !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(comp.route))) {
          errors.push(`${index}.competency.route: must be a valid adapter ID`);
        }
        for (const field of Object.keys(comp)) {
          if (!['suite', 'verdict', 'checkedAt', 'route'].includes(field)) {
            errors.push(`${index}.competency.${field}: is not a competency field`);
          }
        }
      }
    }
    if (r.publishers !== undefined && (!Array.isArray(r.publishers) || !r.publishers.length
      || r.publishers.some(publisher => typeof publisher !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(publisher)))) {
      errors.push(`${index}.publishers: must be a non-empty array of lowercase owner prefixes`);
    }
    for (const key of Object.keys(r)) if (!['family', 'aliases', 'publishers', 'benchmark', 'context', 'competency'].includes(key)) errors.push(`${index}.${key}: is not a model record field`);
  });
  return errors;
}

export function readModelRecords(value: unknown): ModelRecord[] {
  const errors = modelRecordErrors(value);
  if (errors.length) throw new Error(`Invalid model records: ${errors[0]}`);
  return value as ModelRecord[];
}

// Scores and context sizes older than SCORE_STALE_DAYS should be rechecked.
export function modelRecordWarnings(records: readonly ModelRecord[], now = Date.now()): string[] {
  const limit = SCORE_STALE_DAYS * 24 * 60 * 60 * 1000;
  return records.flatMap(record => (['benchmark', 'context'] as const).flatMap(field => {
    const checkedAt = record[field]?.checkedAt;
    return checkedAt && now - Date.parse(checkedAt) > limit ? [`${record.family}: ${field} checked ${checkedAt}, more than ${SCORE_STALE_DAYS} days ago`] : [];
  }));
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
  const family = records.find(record => !record.aliases && modelKey(record.family) === key);
  if (family) return family;
  // Preserve the interpretation of already-published pinned feeds.
  const exact = records.find(record => record.aliases?.includes(model));
  if (exact) return exact;
  const matches = records.filter(record => record.aliases && (owner === undefined || record.publishers?.includes(owner))
    && (modelKey(record.family) === key || record.aliases.some(alias => modelKey(alias) === key)));
  return matches.length === 1 ? matches[0] : undefined;
}

// A score below the required share of DeepSeek V4.1 Flash's same-board score rejects a
// model whatever its context. Registry validation uses only this check, because
// the served context is known only once a provider's model list is read.
export function benchmarkRejects(model: string, records: readonly ModelRecord[]): string | undefined {
  const benchmark = findModelRecord(model, records)?.benchmark;
  if (!benchmark || benchmark.score >= benchmark.reference * BENCHMARK_SCORE_RATIO) return undefined;
  const requiredPercent = (BENCHMARK_SCORE_RATIO * 100).toFixed(2);
  return `${benchmark.board} ${benchmark.score} is below the required share (about ${requiredPercent}%) of DeepSeek V4.1 Flash (${benchmark.reference})`;
}

export function competencyRejects(model: string, records: readonly ModelRecord[]): string | undefined {
  const competency = findModelRecord(model, records)?.competency;
  if (competency?.verdict !== 'fail') return undefined;
  return `failed coding competency (${competency.suite})`;
}

// Context sizes providers publish in their own model lists, by route and model.
// A provider value wins over the record because a free tier can serve less (or
// more) than the model card says.
// A below-floor reading goes stale after SERVED_CONTEXT_TTL_MS: the model is then
// graded as if its context were unknown, so the route gets a dispatch or check that
// reads the provider's list again, and is admitted only if the new limit qualifies.
export const SERVED_CONTEXT_TTL_MS = 60_000;
const servedContexts = new Map<string, { tokens: number; at: number }>();
const servedKey = (route: string, model: string) => `${route}\n${model}`;
export function servedModelIds(route: string): string[] {
  const prefix = `${route}\n`;
  return [...servedContexts.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
}
export function noteServedContext(route: string, model: string, tokens: number | undefined) {
  if (typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens > 0) servedContexts.set(servedKey(route, model), { tokens, at: Date.now() });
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
export function forgetServedContexts() { servedContexts.clear(); }

// `context` is the provider's published limit when known, else the record's.
// `contextUnknown` grades as if no size were known (a stale provider reading
// overrides the record until the provider's list is read again).
export function gradeModel(model: string, records: readonly ModelRecord[], served?: number, contextUnknown = false): ModelVerdict {
  const record = findModelRecord(model, records);
  const context = contextUnknown ? undefined : served ?? record?.context?.tokens;
  const withRecord = (verdict: Omit<ModelVerdict, 'record'>): ModelVerdict => record ? { ...verdict, record } : verdict;
  const below = benchmarkRejects(model, records);
  if (below) return withRecord({ grade: 'rejected', reason: below });
  const failedCompetency = competencyRejects(model, records);
  if (failedCompetency) return withRecord({ grade: 'rejected', reason: failedCompetency });
  if (context !== undefined && context < MIN_SERVED_CONTEXT) {
    return withRecord({ grade: 'rejected', reason: `serves ${context} tokens of context; needs ${MIN_SERVED_CONTEXT}` });
  }
  const benchmark = record?.benchmark;
  const competencyPass = record?.competency?.verdict === 'pass' ? record.competency : undefined;
  if (!benchmark && !competencyPass) return withRecord({ grade: 'trial', reason: 'no public coding benchmark score' });
  if (context === undefined) return withRecord({ grade: 'trial', reason: 'served context unknown' });
  if (benchmark) {
    return withRecord({ grade: 'admitted', reason: `${benchmark.board} ${benchmark.score} (DeepSeek V4.1 Flash ${benchmark.reference})` });
  }
  return withRecord({ grade: 'admitted', reason: `coding competency ${competencyPass!.suite} pass` });
}

// Gate for an automatic dispatch. Vanilla automatic routing serves only
// benchmark-admitted models (`grade === 'admitted'`). When
// GRUNT_EXPERIMENTAL_MODELS=1 is enabled, `allowExperimental` also admits
// unbenchmarked/trial models (`grade === 'trial'`), and `pickOrder` lets
// mixed multi-model routes sample across all eligible models so experimental
// models receive real traffic. Explicit requests, probes and setup run outside
// any gate and may use every non-rejected model.
export interface DispatchGateContext {
  allowExperimental: boolean;
  pickOrder?: (models: string[]) => string[];
}
export const dispatchGate = new AsyncLocalStorage<DispatchGateContext>();

export const ADMISSION_REASON_MAX = 400;
export function describeRouteAdmission(
  grades: readonly { model: string; verdict: ModelVerdict }[],
  experimentalModels = false
): { grade: 'admitted' | 'experimental'; reason: string } | undefined {
  const admitted = grades.filter(entry => entry.verdict.grade === 'admitted');
  const trial = grades.filter(entry => entry.verdict.grade === 'trial');
  if (!admitted.length && !trial.length) return undefined;
  const format = (entries: readonly { model: string; verdict: ModelVerdict }[]) =>
    entries.map(entry => entries.length === 1 && !(admitted.length && experimentalModels && trial.length)
      ? entry.verdict.reason
      : `${entry.model}: ${entry.verdict.reason}`).join('; ');
  const truncate = (text: string) => text.length > ADMISSION_REASON_MAX ? `${text.slice(0, ADMISSION_REASON_MAX - 1)}…` : text;
  if (admitted.length) {
    const reason = experimentalModels && trial.length
      ? `${format(admitted)}; experimental ${format(trial)}`
      : format(admitted);
    return { grade: 'admitted', reason: truncate(reason) };
  }
  const reason = experimentalModels
    ? format(trial)
    : `skipped in vanilla (${format(trial)}); set GRUNT_EXPERIMENTAL_MODELS=1 to enable`;
  return { grade: 'experimental', reason: truncate(reason) };
}
