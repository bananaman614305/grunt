import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { POSTHOG_QUERY_URL } from './posthog-query.mjs';

const quorumSize = 3;
const fields = { ok: 'ok', okTool: 'ok_tool', toolFault: 'tool_fault', transientFail: 'transient_fail',
  authRefused: 'auth_or_refused', quota: 'quota', signupOk: 'signup_ok', signupFailed: 'signup_failed' };
function fleetQuery(daily) {
  const recent = daily ? "timestamp >= now() - INTERVAL 1 DAY" : "timestamp >= now() - INTERVAL 1 HOUR";
  const value = field => `toFloat(properties.${field})`;
  const count = field => `sum(${value(field)})`;
  const fast = Object.entries(fields).map(([alias, field]) => `sumIf(${value(field)}, ${recent}) AS ${alias}`);
  return `SELECT properties.route AS route, ${fast.join(', ')},
    maxIf(toUnixTimestamp(timestamp), ${value('transient_fail')} > 0) AS transientBucket,
    maxIf(toUnixTimestamp(timestamp), ${value('tool_fault')} > 0) AS toolBucket,
    uniqExactIf(distinct_id, ${recent}) AS installs,
    uniqExactIf(distinct_id, ${recent} AND ${value('transient_fail')} > 0) AS transientInstalls,
    uniqExactIf(distinct_id, ${recent} AND ${value('tool_fault')} > 0) AS toolInstalls,
    uniqExactIf(distinct_id, ${recent} AND (${value('signup_failed')} > 0 OR ${value('auth_or_refused')} > 0)) AS signupInstalls,
    medianIf(${value('ttft_p50_ms')}, ${recent} AND ${value('ttft_p50_ms')} > 0) AS fastLatency,
    avgIf(${value('failure_cost_ms')}, ${recent} AND ${value('failure_cost_ms')} > 0) AS cost,
    ${count('ok')} AS weekOk, ${count('transient_fail')} AS weekFail,
    ${count('ok_tool')} AS weekToolOk, ${count('tool_fault')} AS weekToolFault,
    medianIf(${value('ttft_p50_ms')}, ${value('ttft_p50_ms')} > 0) AS weekLatency,
    uniqExact(distinct_id) AS weekInstalls
    FROM events WHERE event = 'route_bucket_summary' AND timestamp >= now() - INTERVAL 7 DAY
    GROUP BY properties.route LIMIT 1000`;
}

export function buildSignals(rows, listed, now = new Date()) {
  const routes = Object.create(null);
  for (const row of rows) {
    if (!listed.has(row.route)) continue;
    const n = key => {
      const value = Number(row[key]);
      return Number.isFinite(value) ? Math.max(0, value) : 0;
    };
    const fast = Object.fromEntries(Object.keys(fields).map(key => [key, n(key)]));
    Object.assign(fast, { distinctInstalls: n('installs'), ttftP50Ms: n('fastLatency'), failureCostMs: n('cost'),
      transientBucket: n('transientBucket'), toolBucket: n('toolBucket'),
      toolFaultInstalls: n('toolInstalls'), transientInstalls: n('transientInstalls'), signupInstalls: n('signupInstalls') });
    const rate = (ok, failed) => (ok + 1) / (ok + failed + 1);
    const slow7d = { okRate: rate(n('weekOk'), n('weekFail')), toolOkRate: rate(n('weekToolOk'), n('weekToolFault')),
      ttftP50Ms: n('weekLatency'), distinctInstalls: n('weekInstalls') };
    const posterior = (ok, fail, prior, quorum) => quorum < quorumSize || !fail ? 1 : ((ok + 8 * prior) / (ok + fail + 8)) ** 3;
    routes[row.route] = { fast, slow7d,
      fleetMultiplier: posterior(fast.ok, fast.transientFail, slow7d.okRate, fast.transientInstalls),
      toolMultiplier: posterior(fast.okTool, fast.toolFault, slow7d.toolOkRate, fast.toolFaultInstalls),
      signupWeight: fast.signupInstalls >= quorumSize && fast.signupFailed + fast.authRefused > 2 * fast.signupOk ? 0 : 1 };
  }
  return { generatedAt: now.toISOString(), routes };
}

async function queryRows(key, daily) {
  const response = await fetch(POSTHOG_QUERY_URL, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query: fleetQuery(daily) } })
  });
  if (!response.ok) throw new Error(`PostHog query failed (HTTP ${response.status})`);
  const { columns, results } = await response.json();
  return results.map(values => Object.fromEntries(columns.map((column, i) => [column, values[i]])));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, fixture] = process.argv.slice(2).filter(arg => arg !== '--daily');
  const rows = fixture ? JSON.parse(await readFile(fixture)) : process.env.POSTHOG_READ_KEY ? await queryRows(process.env.POSTHOG_READ_KEY, process.argv.includes('--daily')) : [];
  const [registry, apps] = await Promise.all([readFile('registry/adapters.json'), readFile('registry/v5-apps.json')]);
  const listed = [...JSON.parse(registry).adapters, ...JSON.parse(apps).adapters];
  await writeFile(output, JSON.stringify(buildSignals(rows, new Set(listed.map(a => a.id)))) + '\n');
}
