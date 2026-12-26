import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = await mkdtemp(join(tmpdir(), 'grunt-routing-report-'));
try {
  const artifact = join(directory, 'report.json');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const run = spawnSync(process.execPath, [join(root, 'node_modules/vitest/vitest.mjs'), 'run', 'src/local/production-routing-benchmark.test.ts'], {
    cwd: root, env: { ...process.env, GRUNT_ROUTING_BENCHMARK_ARTIFACT: artifact }, stdio: ['ignore', 2, 2]
  });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exitCode = run.status ?? 1;
  else process.stdout.write(await readFile(artifact));
} finally { await rm(directory, { recursive: true, force: true }); }
