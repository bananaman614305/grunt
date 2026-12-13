import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readModelRecords, type ModelRecord } from '../model-gate.js';
import {
  DEFAULT_MODELS_DEV_URL,
  DEFAULT_OPENROUTER_URL,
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
    benchmark: {
      board: 'terminal-bench',
      score: 38.5,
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
    benchmark: {
      board: 'terminal-bench',
      score: 44.2,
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
    competency: {
      suite: 'coding-v1',
      verdict: 'pass',
      checkedAt: '2026-12-12',
      route: 'exaone'
    }
  }
];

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
  benchmarks,
  failOpenRouter = false,
  failModelsDev = false
}: {
  openRouter?: unknown;
  modelsDev?: unknown;
  benchmarks?: unknown;
  failOpenRouter?: boolean;
  failModelsDev?: boolean;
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
    if (url === 'https://benchmarks.example/scores.json' && benchmarks !== undefined) {
      return Response.json(benchmarks);
    }
    return new Response('not found', { status: 404 });
  };
}

describe('sync-model-benchmarks', () => {
  it('refreshes changed, missing, and stale context/benchmark fields while preserving competency and fresh records', async () => {
    const result = await syncModelRecords({
      records: baseRecords,
      benchmarksUrl: 'https://benchmarks.example/scores.json',
      today: '2026-12-12',
      fetcher: fixtureFetcher({
        benchmarks: [
          {
            family: 'GLM 5.4',
            board: 'terminal-bench',
            score: 45.0,
            reference: 38.5,
            url: 'https://www.tbench.ai/leaderboard'
          }
        ]
      })
    });

    expect(result.changed).toBe(true);
    expect(result.fetchedSources).toEqual(['openrouter', 'models.dev', 'benchmarks']);
    expect(result.sourceErrors).toEqual([]);

    // Fresh unchanged record is untouched (idempotent).
    expect(result.records[0]).toEqual(baseRecords[0]);
    // Changed context & benchmark updated.
    expect(result.records[1]!.context).toEqual({
      tokens: 1048576,
      url: DEFAULT_OPENROUTER_URL,
      checkedAt: '2026-12-12'
    });
    expect(result.records[1]!.benchmark).toEqual({
      board: 'terminal-bench',
      score: 45.0,
      reference: 38.5,
      url: 'https://www.tbench.ai/leaderboard',
      checkedAt: '2026-12-12'
    });
    // Missing context filled from models.dev while preserving competency untouched.
    expect(result.records[2]).toEqual({
      family: 'K EXAONE',
      competency: { suite: 'coding-v1', verdict: 'pass', checkedAt: '2026-12-12', route: 'exaone' },
      context: { tokens: 262144, url: DEFAULT_MODELS_DEV_URL, checkedAt: '2026-12-12' }
    });
    expect(readModelRecords(result.records)).toEqual(result.records);

    // Running a second time with the same data is a clean no-op.
    const second = await syncModelRecords({
      records: result.records,
      benchmarksUrl: 'https://benchmarks.example/scores.json',
      today: '2026-12-12',
      fetcher: fixtureFetcher({
        benchmarks: [
          {
            family: 'GLM 5.4',
            board: 'terminal-bench',
            score: 45.0,
            reference: 38.5,
            url: 'https://www.tbench.ai/leaderboard'
          }
        ]
      })
    });
    expect(second.changed).toBe(false);
    expect(second.changes).toEqual([]);
  });

  it('continues when one public source fails and throws only if all sources fail', async () => {
    const partial = await syncModelRecords({
      records: baseRecords,
      today: '2026-12-12',
      fetcher: fixtureFetcher({ failOpenRouter: true })
    });
    expect(partial.fetchedSources).toEqual(['models.dev']);
    expect(partial.sourceErrors).toEqual([
      expect.objectContaining({ source: 'openrouter', error: expect.stringContaining('HTTP 503') })
    ]);
    expect(partial.records[2]!.context?.tokens).toBe(262144);

    await expect(syncModelRecords({
      records: baseRecords,
      today: '2026-12-12',
      fetcher: fixtureFetcher({ failOpenRouter: true, failModelsDev: true })
    })).rejects.toThrow(/All metadata sources failed/);
  });

  it('supports --check (exit 1 on drift, exit 0 when clean) and --write CLI modes', async () => {
    const dir = await tempDir();
    const modelsPath = join(dir, 'models.json');
    await writeFile(modelsPath, `${JSON.stringify(baseRecords, null, 2)}\n`, 'utf8');
    const fetcher = fixtureFetcher();

    const checkDrift = await runSyncCli(['--check', '--models', modelsPath, '--today', '2026-12-12'], { fetcher });
    expect(checkDrift.exitCode).toBe(1);
    expect(JSON.parse(checkDrift.stdout)).toMatchObject({ mode: 'check', changed: true, changeCount: 2 });

    const writeRes = await runSyncCli(['--write', '--models', modelsPath, '--today', '2026-12-12'], { fetcher });
    expect(writeRes.exitCode).toBe(0);
    expect(JSON.parse(writeRes.stdout)).toMatchObject({ mode: 'write', changed: true, wrote: true, changeCount: 2 });

    const written = readModelRecords(JSON.parse(await readFile(modelsPath, 'utf8')));
    expect(written.find(r => r.family === 'K EXAONE')?.context?.tokens).toBe(262144);

    const checkClean = await runSyncCli(['--check', '--models', modelsPath, '--today', '2026-12-12'], { fetcher });
    expect(checkClean.exitCode).toBe(0);
    expect(JSON.parse(checkClean.stdout)).toMatchObject({ mode: 'check', changed: false, changeCount: 0 });
  });
});
