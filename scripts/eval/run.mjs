import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { daemonJson, diagnosticCursor, diagnosticTotals } from './diagnostics.mjs';
import { pi, preparePi, runArm } from './pi.mjs';
import { tasks } from './tasks.mjs';

const execute = promisify(execFile);
const checkFile = fileURLToPath(new URL('./check.mjs', import.meta.url));
const arms = ['managed', 'vanilla'];
const fixtureOnly = process.argv[2] === '--check-fixtures';
const env = process.env;
const profile = resolve(env.GRUNT_EVAL_PI_PROFILE ?? env.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent'));
const resultsDir = resolve(env.GRUNT_EVAL_RESULTS_DIR ?? join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'grunt-eval'));
const repositories = {
  apm: env.GRUNT_EVAL_APM_REPO,
  grunt: env.GRUNT_EVAL_GRUNT_REPO ?? 'https://github.com/bananaman614305/grunt.git',
};
const stop = new AbortController();
const git = (args, cwd) => execute('git', args, {
  cwd, timeout: 60_000, signal: stop.signal, env: { ...env, GIT_TERMINAL_PROMPT: '0' },
});

async function checkout(source, directory, commit) {
  await git(['clone', '--quiet', '--no-hardlinks', '--no-checkout', source, directory]);
  await git(['checkout', '--quiet', '--detach', commit], directory);
  await git(['remote', 'remove', 'origin'], directory);
}

async function check(task, directory, extraEnv = {}) {
  try {
    await execute(process.execPath, ['--experimental-vm-modules', checkFile, task.id, directory], {
      cwd: directory, timeout: 10_000, maxBuffer: 64 * 1024,
      env: { PATH: env.PATH, ...extraEnv },
    });
    return { passed: true };
  } catch (error) {
    return { passed: false, assertion: error.code === 1, detail: error.stderr?.trim() ?? error.message };
  }
}

async function prepare(root) {
  const sources = {};
  for (const { repository, commit } of tasks) {
    if (sources[repository]) continue;
    const source = join(root, repository + '.git');
    await git(['init', '--quiet', '--bare', '--initial-branch=main', source]);
    await git(['fetch', '--quiet', '--depth=1', '--no-tags', '--', repositories[repository], commit], source);
    await git(['update-ref', 'refs/heads/main', commit], source);
    sources[repository] = source;
  }
  return sources;
}

const round = value => Math.round(value * 10) / 10;
function summarize(rows, diagnosticsHealthy) {
  return arms.map(arm => {
    const results = rows.filter(row => row.arm === arm);
    const passed = results.filter(row => row.passed).length;
    const count = key => results.reduce((sum, row) => sum + row.diagnostics[key], 0);
    const metered = count('metered');
    const attempts = count('attempts');
    const requests = count('requests');
    const compositions = count('compositions');
    const tokens = count('inputTokens') + count('outputTokens');
    const completeUsage = diagnosticsHealthy && metered === attempts
      && requests === count('finished') && results.every(row => row.diagnostics.requests > 0);
    return {
      arm, passed, tasks: results.length, tokens: metered || tokens ? tokens : null,
      tokensPerPass: passed && (metered || tokens) ? Math.round(tokens / passed) : null,
      completeUsage, metered, attempts, requests, compositions,
      wallMinutes: round(results.reduce((sum, row) => sum + row.wallMs, 0) / 60_000),
      stuckMinutes: results.reduce((sum, row) => sum + row.stuckMinutes, 0),
    };
  });
}

function render(result) {
  const lines = [
    `Grunt eval ${result.startedAt} · daemon ${result.daemonVersion} · Pi ${result.piVersion} · ${tasks[0].minutes} min/task\n`,
    '| Arm | Tasks passed | Reported tokens/pass | Metered attempts | Request composition | Wall min | Stuck min |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const row of result.summary) {
    const efficiency = row.tokensPerPass === null ? '—' : (row.completeUsage ? '' : '≥') + row.tokensPerPass;
    lines.push(`| ${row.arm} | ${row.passed}/${row.tasks} | ${efficiency} | ${row.metered}/${row.attempts} | ${row.compositions}/${row.requests} | ${row.wallMinutes} | ${row.stuckMinutes} |`);
  }
  return lines.join('\n') + '\n';
}

async function run(root, id, startedAt) {
  const sources = await prepare(root);
  // A misconfigured or already-passing fixture must not count as a coding result.
  for (const task of tasks) {
    const baseline = join(root, task.id + '-baseline');
    await checkout(sources[task.repository], baseline, task.commit);
    const verdict = await check(task, baseline);
    if (!verdict.assertion) {
      throw new Error(`${task.id} must fail a baseline assertion. ${verdict.detail ?? 'The check passed.'}`);
    }
    await rm(baseline, { recursive: true, force: true });
  }
  if (fixtureOnly) {
    console.log(`${tasks.length} fixture checks failed as expected on their pinned commits.`);
    return;
  }

  const [version, { daemon: running }] = await Promise.all([
    execute(pi, ['--version'], { timeout: 15_000 }),
    daemonJson('observe?limit=0'),
  ]);
  if (!running?.version) throw new Error('Could not identify the running Grunt daemon');
  const journal = await diagnosticCursor();
  await journal.read(() => {});
  const rows = [];
  const callers = tasks.flatMap((_, index) => arms.map(arm => `eval-${id}-${index}-${arm}`));
  const diagnostics = diagnosticTotals(callers);
  let diagnosticsHealthy = true;
  for (const [index, task] of tasks.entries()) {
    stop.signal.throwIfAborted();
    const pair = [];
    for (const [armIndex, arm] of arms.entries()) {
      const directory = join(root, task.id + '-' + arm);
      await mkdir(directory);
      const caller = callers[index * arms.length + armIndex];
      const cwd = join(directory, 'repo');
      await checkout(sources[task.repository], cwd, task.commit);
      const piProfile = await preparePi(profile, directory, arm, caller);
      pair.push({
        task, arm, caller, profile: piProfile, cwd,
        grade: async () => (await check(task, cwd, piProfile.env)).passed,
      });
    }
    const started = performance.now();
    const roundStop = new AbortController();
    const deadline = AbortSignal.any([stop.signal, roundStop.signal, AbortSignal.timeout(task.minutes * 60_000)]);
    const outcomes = await Promise.allSettled(pair.map(async item => {
      try {
        const result = await runArm({ ...item, started, signal: deadline });
        return { ...result, task: task.id, arm: item.arm, caller: item.caller };
      } catch (error) {
        roundStop.abort(error);
        throw error;
      }
    }));
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
    stop.signal.throwIfAborted();
    rows.push(...outcomes.map(outcome => outcome.value));
    const settled = await journal.settle();
    diagnosticsHealthy &&= settled;
    await journal.read(diagnostics.read);
  }
  const ended = await daemonJson('observe?limit=0');
  if (ended.daemon?.version !== running.version || ended.daemon?.startedAt !== running.startedAt) {
    throw new Error('The Grunt daemon changed during the eval');
  }
  for (const row of rows) row.diagnostics = diagnostics.get(row.caller);
  const result = {
    id, startedAt, completedAt: new Date().toISOString(), daemonVersion: running.version,
    piVersion: version.stdout.trim(), diagnosticsHealthy, rows,
    fixtures: tasks.map(({ id, repository, commit, minutes }) => ({ id, repository, commit, minutes })),
    summary: summarize(rows, diagnosticsHealthy),
  };
  const table = render(result);
  await mkdir(resultsDir, { recursive: true });
  const name = join(resultsDir, startedAt.replaceAll(':', '-') + '-' + id);
  await writeFile(name + '.json', JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  await writeFile(name + '.md', table, { flag: 'wx' });
  process.stdout.write(table);
  if (rows.some(row => row.diagnostics.requests === 0)) {
    throw new Error('A task arm had no attributed daemon requests. See the run JSON.');
  }
}

process.umask(0o077);
if ((process.argv.length > 2 && (!fixtureOnly || process.argv.length !== 3)) || !repositories.apm) {
  console.error('Set GRUNT_EVAL_APM_REPO and run npm run eval [-- --check-fixtures]');
  process.exitCode = 1;
} else {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => stop.abort(new Error(`Eval interrupted by ${signal}`)));
  }
  const root = await mkdtemp(join(tmpdir(), 'grunt-eval-'));
  try {
    await run(root, randomBytes(5).toString('hex'), new Date().toISOString());
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
