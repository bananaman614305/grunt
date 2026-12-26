import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readModelRecords, type ModelRecord } from '../model-gate.js';
import { bundledModels } from '../registry.js';
import {
  DEFAULT_BENCHMARKS_URL,
  DEFAULT_MODELS_DEV_URL,
  DEFAULT_OPENROUTER_URL,
  extractTbenchLeaderboard,
  runSyncCli,
  syncModelRecords
} from '../../scripts/sync-model-benchmarks.mjs';

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'grunt-sync-models-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const baseRecords: ModelRecord[] = [
  {
    family: 'DeepSeek V4.1 Flash',
    score: 100,
    source: {
      board: 'terminal-bench',
      raw: 38.5,
      reference: 38.5,
      url: 'https://www.tbench.ai/leaderboard',
      checkedAt: '2026-12-04'
    },
    context: {
      tokens: 1048576,
      url: 'https://openrouter.ai/api/v1/models',
      checkedAt: '2026-12-04'
    }
  },
  {
    family: 'GLM 5.4',
    score: 114.8,
    source: {
      board: 'terminal-bench',
      raw: 44.2,
      reference: 38.5,
      url: 'https://www.tbench.ai/leaderboard',
      checkedAt: '2026-10-01'
    },
    context: {
      tokens: 524288,
      url: 'https://openrouter.ai/api/v1/models',
      checkedAt: '2026-10-01'
    }
  },
  {
    family: 'K EXAONE',
    score: 1,
    source: {
      board: 'coding-v1',
      checkedAt: '2026-12-12',
      route: 'exaone'
    }
  }
];

const tbenchHtmlFixture = `
<!DOCTYPE html><html><body><script>
self.__next_f.push([1,
  "{\\"model_display\\":{\\"url\\":\\"https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017\\",\\"label\\":\\"DeepSeek V4.1 Flash 1017\\"},\\"metrics\\":{\\"accuracy\\":38.48}}," +
  "{\\"model_display\\":{\\"url\\":\\"https://openrouter.ai/z-ai/glm-5.4\\",\\"label\\":\\"GLM 5.4\\"},\\"metrics\\":{\\"accuracy\\":45.04}}"
]);
</script></body></html>
`;

function fixtureFetcher({
  openRouter = {
    data: [
      { id: 'deepseek/deepseek-v4.1-flash:free', context_length: 1048576 },
      { id: 'z-ai/glm-5.4', context_length: 1048576 }
    ]
  },
  modelsDev = {
    lg: {
      models: {
        'k-exaone': { id: 'k-exaone', name: 'K EXAONE', limit: { context: 262144 } }
      }
    }
  },
  benchmarksHtml = tbenchHtmlFixture,
  benchmarksJson,
  failOpenRouter = false,
  failModelsDev = false,
  failBenchmarks = false
}: {
  openRouter?: unknown;
  modelsDev?: unknown;
  benchmarksHtml?: string;
  benchmarksJson?: unknown;
  failOpenRouter?: boolean;
  failModelsDev?: boolean;
  failBenchmarks?: boolean;
} = {}) {
  return async (url: string) => {
    if (url === DEFAULT_OPENROUTER_URL) {
      if (failOpenRouter) return new Response('unavailable', { status: 503 });
      return Response.json(openRouter);
    }
    if (url === DEFAULT_MODELS_DEV_URL) {
      if (failModelsDev) return new Response('unavailable', { status: 503 });
      return Response.json(modelsDev);
    }
    if (url === DEFAULT_BENCHMARKS_URL) {
      if (failBenchmarks) return new Response('unavailable', { status: 503 });
      if (benchmarksJson !== undefined) return Response.json(benchmarksJson);
      return new Response(benchmarksHtml, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    if (url === 'https://benchmarks.example/scores.json' && benchmarksJson !== undefined) {
      return Response.json(benchmarksJson);
    }
    return new Response('not found', { status: 404 });
  };
}

describe('sync-model-benchmarks', () => {
  it('keeps the hosted IFM competency record scoped when public family metadata matches its model ID', async () => {
    const ifm = bundledModels.find(record => record.source?.route === 'ifm')!;
    const result = await syncModelRecords({
      records: [ifm],
      today: '2026-12-26',
      fetcher: fixtureFetcher({
        openRouter: { data: [{ id: 'ifm/k2-horizon-375b-a23b', context_length: 128000 }] },
        benchmarksJson: [{
          family: 'K2 Horizon 375B A23B', board: 'terminal-bench', raw: 38.5,
          reference: 38.5, url: DEFAULT_BENCHMARKS_URL
        }]
      })
    });
    expect(result.records).toEqual([ifm]);
    expect(result.changes).toEqual([]);
  });

  it('refreshes default Terminal-Bench scores and OpenRouter/models.dev contexts while preserving quiz scores and fresh records', async () => {
    const result = await syncModelRecords({
      records: baseRecords,
      today: '2026-12-12',
      fetcher: fixtureFetcher()
    });

    expect(result.changed).toBe(true);
    expect(result.fetchedSources).toEqual(['openrouter', 'models.dev', 'benchmarks']);
    expect(result.sourceErrors).toEqual([]);

    // Fresh unchanged record is untouched (idempotent).
    expect(result.records[0]).toEqual(baseRecords[0]);
    // Changed context & tbench.ai score updated.
    expect(result.records[1]!.context).toEqual({
      tokens: 1048576,
      url: DEFAULT_OPENROUTER_URL,
      checkedAt: '2026-12-12'
    });
    expect(result.records[1]!.score).toBe(116.9);
    expect(result.records[1]!.source).toEqual({
      board: 'terminal-bench',
      raw: 45.0,
      reference: 38.5,
      url: DEFAULT_BENCHMARKS_URL,
      checkedAt: '2026-12-12'
    });
    // Missing context filled from models.dev while preserving quiz score untouched.
    expect(result.records[2]).toEqual({
      family: 'K EXAONE',
      score: 1,
      source: { board: 'coding-v1', checkedAt: '2026-12-12', route: 'exaone' },
      context: { tokens: 262144, url: DEFAULT_MODELS_DEV_URL, checkedAt: '2026-12-12' }
    });
    expect(readModelRecords(result.records)).toEqual(result.records);

    // Running a second time with the same data is a clean no-op.
    const second = await syncModelRecords({
      records: result.records,
      today: '2026-12-12',
      fetcher: fixtureFetcher()
    });
    expect(second.changed).toBe(false);
    expect(second.changes).toEqual([]);
  });

  it('rejects a partial benchmark update that introduces an inconsistent same-board reference and refuses to write', async () => {
    const dir = await tempDir();
    const modelsPath = join(dir, 'models.json');
    const originalText = `${JSON.stringify(baseRecords, null, 2)}\n`;
    await writeFile(modelsPath, originalText, 'utf8');

    // Only GLM 5.4 is updated with a different reference (40.0 vs DeepSeek's 38.5 on terminal-bench).
    const conflictingFetcher = fixtureFetcher({
      benchmarksJson: [
        {
          family: 'GLM 5.4',
          board: 'terminal-bench',
          raw: 45.0,
          reference: 40.0,
          url: DEFAULT_BENCHMARKS_URL
        }
      ]
    });

    await expect(runSyncCli(['--write', '--models', modelsPath, '--today', '2026-12-12'], { fetcher: conflictingFetcher }))
      .rejects.toThrow(/differs from another record on terminal-bench/);

    // Original models.json on disk must remain untouched.
    expect(await readFile(modelsPath, 'utf8')).toBe(originalText);

    await expect(syncModelRecords({
      records: [{ family: 123 as unknown as string, score: 100 }],
      today: '2026-12-12',
      fetcher: fixtureFetcher()
    })).rejects.toThrow(/Invalid candidate model records: 0\.family:/);

    await expect(syncModelRecords({
      records: [null as unknown as ModelRecord],
      today: '2026-12-12',
      fetcher: fixtureFetcher()
    })).rejects.toThrow(/Invalid candidate model records: 0: must be an object/);
  });

  it('continues when one public source fails and throws only if all sources fail', async () => {
    const partial = await syncModelRecords({
      records: baseRecords,
      today: '2026-12-12',
      fetcher: fixtureFetcher({ failOpenRouter: true, failBenchmarks: true })
    });
    expect(partial.fetchedSources).toEqual(['models.dev']);
    expect(partial.sourceErrors).toEqual([
      expect.objectContaining({ source: 'openrouter', error: expect.stringContaining('HTTP 503') }),
      expect.objectContaining({ source: 'benchmarks', error: expect.stringContaining('HTTP 503') })
    ]);
    expect(partial.records[2]!.context?.tokens).toBe(262144);

    await expect(syncModelRecords({
      records: baseRecords,
      today: '2026-12-12',
      fetcher: fixtureFetcher({ failOpenRouter: true, failModelsDev: true, failBenchmarks: true })
    })).rejects.toThrow(/All metadata sources failed/);
  });

  it('supports --check (exit 1 on drift, exit 0 when clean) and --write CLI modes', async () => {
    const dir = await tempDir();
    const modelsPath = join(dir, 'models.json');
    await writeFile(modelsPath, `${JSON.stringify(baseRecords, null, 2)}\n`, 'utf8');
    const fetcher = fixtureFetcher();

    const checkDrift = await runSyncCli(['--check', '--models', modelsPath, '--today', '2026-12-12'], { fetcher });
    expect(checkDrift.exitCode).toBe(1);
    expect(JSON.parse(checkDrift.stdout)).toMatchObject({ mode: 'check', changed: true, changeCount: 3 });

    const writeRes = await runSyncCli(['--write', '--models', modelsPath, '--today', '2026-12-12'], { fetcher });
    expect(writeRes.exitCode).toBe(0);
    expect(JSON.parse(writeRes.stdout)).toMatchObject({ mode: 'write', changed: true, wrote: true, changeCount: 3 });

    const written = readModelRecords(JSON.parse(await readFile(modelsPath, 'utf8')));
    expect(written.find(r => r.family === 'K EXAONE')?.context?.tokens).toBe(262144);
    expect(written.find(r => r.family === 'GLM 5.4')?.score).toBe(116.9);
    expect(written.find(r => r.family === 'GLM 5.4')?.source?.raw).toBe(45.0);

    const checkClean = await runSyncCli(['--check', '--models', modelsPath, '--today', '2026-12-12'], { fetcher });
    expect(checkClean.exitCode).toBe(0);
    expect(JSON.parse(checkClean.stdout)).toMatchObject({ mode: 'check', changed: false, changeCount: 0 });
  });

  it('indexes org-stripped Terminal-Bench alias keys without overriding direct primary keys or leaking model_org across rows', async () => {
    const html = `
<!DOCTYPE html><html><body><script>
self.__next_f.push([1,
  "{\\"metadata\\":{\\"model_org\\":{\\"url\\":\\"https://deepseek.com/\\",\\"label\\":\\"DeepSeek\\"},\\"model_display\\":{\\"url\\":\\"https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017\\",\\"label\\":\\"DeepSeek V4.1 Flash 1017\\"}},\\"metrics\\":{\\"accuracy\\":38.48}}," +
  "{\\"metadata\\":{\\"agent_org\\":{\\"label\\":\\"SWE-agent\\"},\\"model_org\\":{\\"url\\":\\"https://aws.amazon.com/\\",\\"label\\":\\"Amazon\\"},\\"display_date\\":\\"Dec 1, 2026\\",\\"model_display\\":{\\"url\\":\\"https://docs.aws.amazon.com/bedrock/model-card-amazon-ergo-1-0.html\\",\\"label\\":\\"Amazon Ergo 1.0\\"}},\\"metrics\\":{\\"accuracy\\":30.12}}," +
  "{\\"metadata\\":{\\"model_org\\":{\\"url\\":\\"https://aws.amazon.com/\\",\\"label\\":\\"Amazon\\"},\\"model_display\\":{\\"url\\":\\"https://docs.aws.amazon.com/bedrock/model-card-amazon-ergo-1-0.html\\",\\"label\\":\\"Amazon Ergo 1.0\\"}},\\"metrics\\":{\\"accuracy\\":33.94}}," +
  "{\\"metadata\\":{\\"model_org\\":{\\"label\\":\\"Acme\\"},\\"model_display\\":{\\"label\\":\\"Acme Spark 1.0\\"}},\\"metrics\\":{\\"accuracy\\":61.24}}," +
  "{\\"metadata\\":{\\"model_org\\":{\\"label\\":\\"Other\\"},\\"model_display\\":{\\"label\\":\\"Spark 1.0\\"}},\\"metrics\\":{\\"accuracy\\":42.12}}," +
  "{\\"metadata\\":{\\"model_display\\":{\\"label\\":\\"Acme Unorged 2.0\\"}},\\"metrics\\":{\\"accuracy\\":50.04}}"
]);
</script></body></html>
`;

    const extracted = extractTbenchLeaderboard(html);
    expect(extracted.get('amazon-ergo-1-0')).toEqual({
      score: 88.1,
      source: {
        board: 'terminal-bench',
        raw: 33.9,
        reference: 38.5,
        url: DEFAULT_BENCHMARKS_URL
      }
    });
    expect(extracted.get('ergo-1-0')).toEqual({
      score: 88.1,
      source: {
        board: 'terminal-bench',
        raw: 33.9,
        reference: 38.5,
        url: DEFAULT_BENCHMARKS_URL
      }
    });
    // Direct primary key wins over a higher-scoring org-stripped alias even when the alias appears first.
    expect(extracted.get('acme-spark-1-0')?.source.raw).toBe(61.2);
    expect(extracted.get('spark-1-0')?.source.raw).toBe(42.1);
    // A row omitting model_org keeps its primary key without inheriting model_org from a previous row.
    expect(extracted.get('acme-unorged-2-0')?.source.raw).toBe(50.0);
    expect(extracted.has('unorged-2-0')).toBe(false);

    const synced = await syncModelRecords({
      records: [
        baseRecords[0]!,
        {
          family: 'Ergo 1.0',
          score: 0,
          context: { tokens: 1048576, url: DEFAULT_OPENROUTER_URL, checkedAt: '2026-12-13' }
        }
      ],
      today: '2026-12-13',
      fetcher: fixtureFetcher({ benchmarksHtml: html })
    });
    expect(synced.changed).toBe(true);
    expect(synced.records[1]!.score).toBe(88.1);
    expect(synced.records[1]!.source).toEqual({
      board: 'terminal-bench',
      raw: 33.9,
      reference: 38.5,
      url: DEFAULT_BENCHMARKS_URL,
      checkedAt: '2026-12-13'
    });
  });
});
