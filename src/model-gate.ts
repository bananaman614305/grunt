// Model admission by measured quality (docs/router.md, "Model gate").
// A model routes at full weight only when a public coding leaderboard scores it
// within BENCHMARK_MARGIN points of DeepSeek V4.1 Flash on the same board and
// it serves at least MIN_SERVED_CONTEXT tokens. A model with no score routes on
// a small trial share; live outcomes then promote or demote it (src/local/live-admission.ts).

export const MIN_SERVED_CONTEXT = 128_000;
export const BENCHMARK_MARGIN = 10;
export const SCORE_STALE_DAYS = 60;
export const BENCHMARK_BOARDS = ['terminal-bench', 'swe-bench-verified'] as const;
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
export interface ModelContext { tokens: number; url: string; checkedAt: string }
export interface ModelRecord { family: string; aliases: string[]; benchmark?: ModelBenchmark; context?: ModelContext }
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
  const references = new Map<string, number>();
  value.forEach((row: unknown, index) => {
    const r = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : undefined;
    if (!r) { errors.push(`${index}: must be an object`); return; }
    if (typeof r.family !== 'string' || !r.family.trim()) errors.push(`${index}.family: must be a non-empty string`);
    if (!Array.isArray(r.aliases) || !r.aliases.length) errors.push(`${index}.aliases: must be a non-empty array`);
    else for (const alias of r.aliases) {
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
    for (const key of Object.keys(r)) if (!['family', 'aliases', 'benchmark', 'context'].includes(key)) errors.push(`${index}.${key}: is not a model record field`);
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

// Provider spellings of one model differ in owner prefix, separators, case,
// `:free`-style tiers and build dates (deepseek/deepseek-v4.1-flash-free,
// DeepSeek-V4.1-Flash-1017-Free). Those parts do not change the model.
const tierTokens = new Set(['free', 'tee', 'batch']);
export function modelKey(id: string): string {
  const name = id.slice(id.lastIndexOf('/') + 1).toLowerCase();
  return name.split(/[^a-z0-9]+/).filter(token => token && !tierTokens.has(token) && !/^\d{4}$/.test(token)).join('-');
}

// The exact alias wins. Otherwise the single record whose family name or an
// alias has the same key; an ambiguous key matches nothing.
export function findModelRecord(model: string, records: readonly ModelRecord[]): ModelRecord | undefined {
  const exact = records.find(record => record.aliases.includes(model));
  if (exact) return exact;
  const key = modelKey(model);
  if (!key) return undefined;
  const matches = records.filter(record => [record.family, ...record.aliases].some(name => modelKey(name) === key));
  return matches.length === 1 ? matches[0] : undefined;
}

// `servedContext` is the provider's own published limit for this model. It wins
// over the record's value because a free tier can serve less than the model card.
export function gradeModel(model: string, records: readonly ModelRecord[], servedContext?: number): ModelVerdict {
  const record = findModelRecord(model, records);
  const context = servedContext ?? record?.context?.tokens;
  const withRecord = (verdict: Omit<ModelVerdict, 'record'>): ModelVerdict => record ? { ...verdict, record } : verdict;
  if (context !== undefined && context < MIN_SERVED_CONTEXT) {
    return withRecord({ grade: 'rejected', reason: `serves ${context} tokens of context; needs ${MIN_SERVED_CONTEXT}` });
  }
  const benchmark = record?.benchmark;
  if (!benchmark) return withRecord({ grade: 'trial', reason: 'no public coding benchmark score' });
  if (benchmark.score < benchmark.reference - BENCHMARK_MARGIN) {
    return withRecord({ grade: 'rejected', reason: `${benchmark.board} ${benchmark.score} is more than ${BENCHMARK_MARGIN} points below DeepSeek V4.1 Flash (${benchmark.reference})` });
  }
  if (context === undefined) return withRecord({ grade: 'trial', reason: 'served context unknown' });
  return withRecord({ grade: 'admitted', reason: `${benchmark.board} ${benchmark.score} (DeepSeek V4.1 Flash ${benchmark.reference})` });
}
