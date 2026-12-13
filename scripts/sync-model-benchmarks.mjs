import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/models';
export const DEFAULT_MODELS_DEV_URL = 'https://models.dev/api.json';
export const DEFAULT_MODELS_PATH = 'registry/models.json';
export const DEFAULT_STALE_DAYS = 45;
const FETCH_TIMEOUT_MS = 15_000;
const DAY_PATTERN = /^\d{4}-\d\d-\d\d$/;
const BENCHMARK_BOARDS = new Set(['terminal-bench', 'swe-bench-verified', 'terminal-bench-2.1', 'terminal-bench-4.0']);

// Keep normalized family keys identical to src/model-gate.ts.
const offerLabels = /(?:-(?:free|eco|economy|tee|batch|starter|gatewayai|(?:20\d{2}-?)?(?:0[1-9]|1[0-2])-?(?:0[1-9]|[12]\d|3[01])))+$/;
export function modelKey(id) {
  return String(id).slice(String(id).lastIndexOf('/') + 1).toLowerCase()
    .replace(/_v\d+(?:\.\d+)+$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .replace(/^([a-z][a-z0-9]*)-\1-/, '$1-')
    .replace(offerLabels, '');
}

function isPositiveInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function isHttpsUrl(value) {
  try { return typeof value === 'string' && new URL(value).protocol === 'https:'; } catch { return false; }
}

function isValidDay(value) {
  return typeof value === 'string' && DAY_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function assertSafeSourceUrl(raw) {
  const url = new URL(raw);
  if (url.username || url.password || url.hash) {
    throw new Error(`Refusing source URL with credentials or fragment: ${raw}`);
  }
  const loopback = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new Error(`Source URL must use HTTPS or loopback HTTP: ${raw}`);
  }
  return url.href;
}

function isStale(checkedAt, today, staleDays) {
  if (!isValidDay(checkedAt)) return true;
  const ageMs = Date.parse(today) - Date.parse(checkedAt);
  return ageMs > staleDays * 24 * 60 * 60 * 1000;
}

export function extractOpenRouterContexts(payload, sourceUrl = DEFAULT_OPENROUTER_URL) {
  const map = new Map();
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const tokens = row.context_length;
    if (!isPositiveInt(tokens)) continue;
    const rawId = typeof row.id === 'string' ? row.id : '';
    const isVariant = /:(?:extended|nitro|beta|floor)\b/i.test(rawId);
    const candidates = [rawId, typeof row.name === 'string' ? row.name : ''].filter(Boolean);
    for (const candidate of candidates) {
      const key = modelKey(candidate);
      if (!key) continue;
      const existing = map.get(key);
      if (!existing || existing.isVariant && !isVariant) {
        map.set(key, { tokens, url: sourceUrl, isVariant });
      }
    }
  }
  return new Map([...map.entries()].map(([key, { tokens, url }]) => [key, { tokens, url }]));
}

export function extractModelsDevContexts(payload, sourceUrl = DEFAULT_MODELS_DEV_URL) {
  const map = new Map();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return map;
  for (const provider of Object.values(payload)) {
    const models = provider && typeof provider === 'object' && !Array.isArray(provider) ? provider.models : undefined;
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
    for (const [modelId, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object') continue;
      const tokens = entry.limit?.context;
      if (!isPositiveInt(tokens)) continue;
      const candidates = [
        typeof entry.id === 'string' ? entry.id : modelId,
        typeof entry.name === 'string' ? entry.name : ''
      ].filter(Boolean);
      for (const candidate of candidates) {
        const key = modelKey(candidate);
        if (key && !map.has(key)) map.set(key, { tokens, url: sourceUrl });
      }
    }
  }
  return map;
}

export function extractBenchmarkUpdates(payload) {
  const map = new Map();
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const family = typeof row.family === 'string' ? row.family : '';
    const key = modelKey(family);
    if (!key) continue;
    const b = row.benchmark && typeof row.benchmark === 'object' ? row.benchmark : row;
    if (!BENCHMARK_BOARDS.has(b.board) || !isPercent(b.score) || !isPercent(b.reference) || !isHttpsUrl(b.url)) continue;
    const checkedAt = isValidDay(b.checkedAt) ? b.checkedAt : undefined;
    map.set(key, {
      board: b.board,
      score: b.score,
      reference: b.reference,
      url: b.url,
      ...(checkedAt ? { checkedAt } : {})
    });
  }
  return map;
}

async function fetchJson(url, fetcher) {
  const safeUrl = assertSafeSourceUrl(url);
  const response = await fetcher(safeUrl, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status} from ${safeUrl}`);
  }
  return response.json();
}

export async function syncModelRecords({
  records,
  openRouterUrl = DEFAULT_OPENROUTER_URL,
  modelsDevUrl = DEFAULT_MODELS_DEV_URL,
  benchmarksUrl,
  today = new Date().toISOString().slice(0, 10),
  staleDays = DEFAULT_STALE_DAYS,
  fetcher = fetch
}) {
  if (!Array.isArray(records)) throw new Error('Expected an array of model records');
  if (!isValidDay(today)) throw new Error(`Invalid date: ${today}`);

  const fetchedSources = [];
  const sourceErrors = [];
  let openRouterContexts = new Map();
  let modelsDevContexts = new Map();
  let benchmarkUpdates = new Map();

  const tasks = [];
  if (openRouterUrl) {
    tasks.push({
      name: 'openrouter',
      url: openRouterUrl,
      load: async () => {
        const json = await fetchJson(openRouterUrl, fetcher);
        openRouterContexts = extractOpenRouterContexts(json, isHttpsUrl(openRouterUrl) ? openRouterUrl : DEFAULT_OPENROUTER_URL);
      }
    });
  }
  if (modelsDevUrl) {
    tasks.push({
      name: 'models.dev',
      url: modelsDevUrl,
      load: async () => {
        const json = await fetchJson(modelsDevUrl, fetcher);
        modelsDevContexts = extractModelsDevContexts(json, isHttpsUrl(modelsDevUrl) ? modelsDevUrl : DEFAULT_MODELS_DEV_URL);
      }
    });
  }
  if (benchmarksUrl) {
    tasks.push({
      name: 'benchmarks',
      url: benchmarksUrl,
      load: async () => {
        const json = await fetchJson(benchmarksUrl, fetcher);
        benchmarkUpdates = extractBenchmarkUpdates(json);
      }
    });
  }
  if (!tasks.length) throw new Error('At least one metadata source URL must be configured');

  await Promise.all(tasks.map(async task => {
    try {
      await task.load();
      fetchedSources.push(task.name);
    } catch (error) {
      sourceErrors.push({ source: task.name, url: task.url, error: error instanceof Error ? error.message : String(error) });
    }
  }));

  if (!fetchedSources.length) {
    throw new Error(`All metadata sources failed: ${sourceErrors.map(entry => `${entry.source}: ${entry.error}`).join('; ')}`);
  }

  const updated = structuredClone(records);
  const changes = [];

  for (const record of updated) {
    const key = modelKey(record.family);
    if (!key) continue;

    // Refresh public context window metadata (OpenRouter preferred, models.dev fallback).
    const contextMatch = openRouterContexts.get(key) ?? modelsDevContexts.get(key);
    if (contextMatch) {
      const current = record.context;
      const needsUpdate = !current
        || current.tokens !== contextMatch.tokens
        || isStale(current.checkedAt, today, staleDays);
      if (needsUpdate) {
        const next = { tokens: contextMatch.tokens, url: contextMatch.url, checkedAt: today };
        changes.push({
          family: record.family,
          field: 'context',
          before: current ?? null,
          after: next
        });
        record.context = next;
      }
    }

    // Refresh public benchmark metadata when a benchmark feed is supplied.
    const benchMatch = benchmarkUpdates.get(key);
    if (benchMatch) {
      const current = record.benchmark;
      const next = {
        board: benchMatch.board,
        score: benchMatch.score,
        reference: benchMatch.reference,
        url: benchMatch.url,
        checkedAt: benchMatch.checkedAt ?? today
      };
      const needsUpdate = !current
        || current.board !== next.board
        || current.score !== next.score
        || current.reference !== next.reference
        || current.url !== next.url
        || isStale(current.checkedAt, today, staleDays);
      if (needsUpdate) {
        changes.push({
          family: record.family,
          field: 'benchmark',
          before: current ?? null,
          after: next
        });
        record.benchmark = next;
      }
    }
  }

  return {
    records: updated,
    changes,
    changed: changes.length > 0,
    fetchedSources,
    sourceErrors
  };
}

export async function runSyncCli(argv, { fetcher = fetch } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      check: { type: 'boolean', default: false },
      write: { type: 'boolean', default: false },
      models: { type: 'string', default: DEFAULT_MODELS_PATH },
      'openrouter-url': { type: 'string', default: DEFAULT_OPENROUTER_URL },
      'models-dev-url': { type: 'string', default: DEFAULT_MODELS_DEV_URL },
      'benchmarks-url': { type: 'string' },
      today: { type: 'string' },
      'stale-days': { type: 'string' },
      help: { type: 'boolean', default: false }
    }
  });
  if (values.help) {
    return {
      exitCode: 0,
      stdout: [
        'Usage: node scripts/sync-model-benchmarks.mjs [--check | --write] [--models registry/models.json]',
        '  [--openrouter-url <url>] [--models-dev-url <url>] [--benchmarks-url <url>] [--today YYYY-MM-DD]',
        'Fetches free public JSON metadata (0 LLM tokens) to refresh context/benchmark fields in registry/models.json.',
        'Exit codes: --check returns 0 if up to date, 1 if updates are available; --write returns 0 after updating.'
      ].join('\n')
    };
  }
  if (values.check && values.write) throw new Error('Choose either --check or --write, not both');
  const mode = values.write ? 'write' : 'check';
  const modelsPath = values.models;
  const staleDays = values['stale-days'] !== undefined ? Number(values['stale-days']) : DEFAULT_STALE_DAYS;
  if (!Number.isSafeInteger(staleDays) || staleDays < 0) throw new Error('Invalid --stale-days value');

  const records = JSON.parse(await readFile(modelsPath, 'utf8'));
  const result = await syncModelRecords({
    records,
    openRouterUrl: values['openrouter-url'] || undefined,
    modelsDevUrl: values['models-dev-url'] || undefined,
    benchmarksUrl: values['benchmarks-url'] || undefined,
    ...(values.today ? { today: values.today } : {}),
    staleDays,
    fetcher
  });

  if (mode === 'write' && result.changed) {
    await writeFile(modelsPath, `${JSON.stringify(result.records, null, 2)}\n`, 'utf8');
  }

  const summary = {
    mode,
    modelsPath,
    changed: result.changed,
    ...(mode === 'write' ? { wrote: result.changed } : {}),
    changeCount: result.changes.length,
    changes: result.changes,
    fetchedSources: result.fetchedSources,
    sourceErrors: result.sourceErrors
  };
  return {
    exitCode: mode === 'check' && result.changed ? 1 : 0,
    stdout: JSON.stringify(summary, null, 2)
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runSyncCli(process.argv.slice(2)).then(({ exitCode, stdout }) => {
    console.log(stdout);
    process.exitCode = exitCode;
  }).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
