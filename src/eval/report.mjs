const round = value => Math.round(value * 10) / 10;
function summarizeArm(results, diagnosticsHealthy) {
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
    arm: results[0].arm, passed, tasks: results.length, tokens: metered || tokens ? tokens : null,
    tokensPerPass: passed && (metered || tokens) ? Math.round(tokens / passed) : null,
    completeUsage, metered, attempts, requests, compositions,
    wallMinutes: round(results.reduce((sum, row) => sum + row.wallMs, 0) / 60_000),
    stuckMinutes: results.reduce((sum, row) => sum + row.stuckMinutes, 0),
  };
}

export function summarize(rows, diagnosticsHealthy) {
  return [...new Set(rows.map(row => row.arm))].map(arm =>
    summarizeArm(rows.filter(row => row.arm === arm), diagnosticsHealthy));
}

export function render(result) {
  const lines = [
    `Grunt eval ${result.startedAt} · daemon ${result.daemonVersion} · Pi ${result.piVersion} · ${result.fixtures[0].minutes} min/task\n`,
    '| Task | Arm | Tasks passed | Reported tokens/pass | Metered attempts | Request composition | Wall min | Stuck min | Provider/model turns |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  const summaries = result.summary.map(row => ({ ...row, task: 'All tasks', servedModels: [] }));
  const taskRows = result.rows.map(row => ({
    ...summarizeArm([row], result.diagnosticsHealthy),
    task: row.task,
    servedModels: row.diagnostics.servedModels,
  }));
  for (const row of [...summaries, ...taskRows]) {
    const efficiency = row.tokensPerPass === null ? '—' : (row.completeUsage ? '' : '≥') + row.tokensPerPass;
    const models = row.servedModels.map(({ source, model, turns }) =>
      `${source ?? 'unreported source'} / ${model ?? 'unreported model'} × ${turns}`).join(', ');
    lines.push(`| ${row.task} | ${row.arm} | ${row.passed}/${row.tasks} | ${efficiency} | ${row.metered}/${row.attempts} | ${row.compositions}/${row.requests} | ${row.wallMinutes} | ${row.stuckMinutes} | ${models || '—'} |`);
  }
  return lines.join('\n') + '\n';
}
