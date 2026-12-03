import type { RecoveryAudit } from './recovery-audit.js';

const common = ['ok', 'failed', 'quota', 'auth', 'signup_ok', 'signup_failed'] as const;
const bucket = ['ok_tool', 'tool_fault', 'transient_fail'] as const;
const fields = [...common, ...bucket];
const limit = 10000;
type Route = { route: string; version: string; event: string } & Record<typeof common[number], number>
  & Record<typeof bucket[number], number | null>;
export interface FleetAudit {
  start: string; end: string;
  heartbeats: { version: string; installs: number }[];
  routes: Route[];
}

function utcWindow(day: string) {
  const start = new Date(day + 'T00:00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || Number.isNaN(+start) || start.toISOString().slice(0, 10) !== day)
    throw new Error('Invalid UTC calendar day');
  const end = new Date(+start + 86400000);
  if (+end > Date.now()) throw new Error('Use a completed UTC day');
  return { start: start.toISOString(), end: end.toISOString() };
}

const versionColumn = (day: string) => 'version_' + day.replaceAll('-', '_');
export function fleetQueries(day: string) {
  const { end } = utcWindow(day);
  const window = `timestamp >= toDateTime('${day} 00:00:00', 'UTC') AND timestamp < toDateTime('${end.slice(0, 10)} 00:00:00', 'UTC')`;
  const version = versionColumn(day);
  const payload = (query: string) => ({ query: { kind: 'HogQLQuery', query } });
  // A heartbeat is one install-day. Select one observed version per install even on upgrade days.
  return {
    heartbeats: payload(`SELECT runtime AS ${version}, count(*) AS installs FROM (
      SELECT distinct_id, max(properties.version) AS runtime FROM events
      WHERE event = 'daemon_heartbeat' AND ${window} GROUP BY distinct_id
    ) GROUP BY runtime ORDER BY runtime LIMIT ${limit}`),
    routes: payload(`SELECT runtime AS ${version}, route, event, ${fields.map(f => `sum(n_${f}) AS ${f}`).join(', ')}
      FROM (SELECT event, max(properties.route) AS route, max(properties.version) AS runtime,
        ${fields.map(f => `max(toFloat(properties.${f})) AS n_${f}`).join(', ')}
        FROM events WHERE event IN ('route_daily_summary', 'route_bucket_summary') AND ${window}
        GROUP BY event, distinct_id, properties.$insert_id)
      GROUP BY runtime, route, event ORDER BY runtime, route, event LIMIT ${limit}`)
  };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an audit object');
  return value as Record<string, unknown>;
}
function label(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new Error('Invalid report label');
  return value;
}
function count(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid report count');
  return value;
}
function rows(input: unknown, columns: string[], normalized: boolean) {
  if (normalized) {
    if (!Array.isArray(input)) throw new Error('Expected audit rows');
    return input.map(object);
  }
  const { columns: names, results, hasMore, error } = object(input);
  if (error || hasMore || !Array.isArray(names) || !Array.isArray(results) || results.length >= limit ||
      names.length !== columns.length || !columns.every(name => names.includes(name))) throw new Error('Incomplete or unexpected PostHog result or UTC window');
  return results.map(row => {
    if (!Array.isArray(row) || row.length !== names.length) throw new Error('Invalid PostHog row');
    return Object.fromEntries(names.map((name, i) => [name, row[i]])) as Record<string, unknown>;
  });
}

export function normalizeFleet(day: string, input: unknown): FleetAudit {
  const window = utcWindow(day);
  const data = object(input);
  const normalized = 'start' in data || 'end' in data;
  if (normalized && (data.start !== window.start || data.end !== window.end)) throw new Error('Unexpected UTC window');
  const version = normalized ? 'version' : versionColumn(day);
  const heartbeats = rows(data.heartbeats, [version, 'installs'], normalized)
    .map(r => ({ version: label(r[version]), installs: count(r.installs) }));
  const routes = rows(data.routes, [version, 'route', 'event', ...fields], normalized).map(r => {
    if (r.event !== 'route_daily_summary' && r.event !== 'route_bucket_summary') throw new Error('Unknown summary schema');
    const counters = Object.fromEntries(common.map(f => [f, count(r[f])])) as Record<typeof common[number], number>;
    const details = Object.fromEntries(bucket.map(f => [f,
      r.event === 'route_daily_summary' || r[f] === null ? null : count(r[f])])) as Record<typeof bucket[number], number | null>;
    return { version: label(r[version]), route: label(r.route), event: r.event, ...counters, ...details };
  });
  return { ...window, heartbeats, routes };
}
const escape = (v: unknown) => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const seconds = (ms: number | null) => ms === null ? 'unknown' : (ms / 1000).toFixed(2) + ' s';
const windowFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
const recoveryHeadline = (a: RecoveryAudit) => `${seconds(a.failedMs)} in failed attempts before successful answers`;
const recoveryCoverage = (a: RecoveryAudit) => `${a.recovered} recovered of ${a.passed} observed successful provider requests. Classified traces (${a.classified}), still open at day end (${a.unfinished}), cancelled (${a.cancelled}), marked incomplete (${a.truncated}). Local diagnostics from one installation, ${windowFormatter.format(a.since)} to ${windowFormatter.format(a.until)}. ${a.countsMatch ? 'Request and attempt finish counts match local metrics.' : 'Event coverage is partial or unverified.'}`;
const traceSummary = (row: RecoveryAudit['slowest'][number]) => `${seconds(row.failedMs)} before recovery in ${seconds(row.elapsedMs)} elapsed. ${row.attempts.map(a => `${a.source} ${a.outcome}${a.failure ? ' (' + a.failure + ')' : ''} ${seconds(a.durationMs)}`).join(' → ')}.`;
function failureTiming(attempt: RecoveryAudit['slowest'][number]['attempts'][number]) {
  if (attempt.outcome !== 'failed') return '';
  const replay = attempt.replayBlockedMs !== null ? 'Replay blocked at ' + seconds(attempt.replayBlockedMs)
    : attempt.replaySafeMs !== null ? 'Known safe to replay at ' + seconds(attempt.replaySafeMs) : 'Replay safety unknown';
  return ` Failure observed by ${seconds(attempt.failureObservedMs)}. ${replay}.`;
}
function traceDetails(row: RecoveryAudit['slowest'][number]) {
  return [
    traceSummary(row),
    `Request ${row.requestId} · ${row.runtimeVersion ?? 'unknown runtime'}`,
    `First usable output ${seconds(row.firstUsableMs)}. Successful attempt accepted at ${seconds(row.acceptedMs)} from request start.`,
    ...row.attempts.map(a => `${a.source} observed eligible at ${seconds(a.firstEligibleMs)}, dispatched at ${seconds(a.startedMs)}, finished at ${seconds(a.endedMs)}.${failureTiming(a)}`)
  ];
}
function beatSummary(beat: RecoveryAudit['beatapi']) {
  const { comparison } = beat;
  const rates = comparison
    ? `Matched ordinary denial rates per denied account-hour. Before ${comparison.before.checksPerDeniedAccountHour.toFixed(2)} (${comparison.before.denied}/${comparison.before.deniedAccountHours} hours). After ${comparison.after.checksPerDeniedAccountHour.toFixed(2)} (${comparison.after.denied}/${comparison.after.deniedAccountHours} hours).`
    : 'Matched denied account-hours are unknown.';
  return `BeatAPI observed account checks (${beat.checks}), ordinary HTTP 403 denials (${beat.ordinaryDenied}), HTTP 403 denials from other paths (${beat.otherDenied}), validated availability observations (${beat.verifiedAvailable}). ${rates} Restored-access rediscovery delay ${seconds(beat.rediscoveryMs)}.`;
}

const coverage = 'PostHog counts distinct anonymous heartbeat installs, runtime versions and reported per-route terminal outcomes. It cannot identify hostnames, cancelled or unfinished attempts, installation-hours, or unsent buckets lost on daemon restart.';

export function renderAudit(day: string, fleet: FleetAudit | undefined, items: unknown, recovery: RecoveryAudit | undefined, html: boolean) {
  const window = utcWindow(day);
  const lines = [day];
  if (recovery) {
    const local = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23' });
    const next = window.end.slice(0, 10);
    if (local.format(recovery.since) !== day + ' 00:00:00' || local.format(recovery.until) !== next + ' 00:00:00' ||
        recovery.since % 1000 || recovery.until % 1000) throw new Error('Unexpected local recovery window');
    lines.push(fleet ? 'Local diagnostics (America/New_York)' : 'local diagnostics only (America/New_York)',
      recoveryHeadline(recovery), recoveryCoverage(recovery), 'Local runtimes: ' + recovery.versions.join(', '),
      ...(html ? recovery.slowest.flatMap(traceDetails) : recovery.slowest.map(traceSummary)), beatSummary(recovery.beatapi));
  }
  if (fleet) {
    lines.push(`PostHog UTC window: ${window.start} to ${window.end} (exclusive)`,
      `Distinct heartbeat installs: ${fleet.heartbeats.reduce((n, r) => n + r.installs, 0)}`,
      ...fleet.heartbeats.map(r => `Runtime ${r.version}: ${r.installs} installs`),
      fleet.routes.length ? 'Terminal outcomes by route, runtime and summary schema' : 'No route summaries received.');
    for (const row of fleet.routes) lines.push(`${row.route} · ${row.version} · ${row.event}: ${fields.map(f => f + ' ' + (row[f] ?? 'unavailable')).join(', ')}`);
  } else lines.push('Fleet aggregates unavailable.');
  lines.push(coverage);
  for (const [handle, id] of Object.entries(object(items))) {
    lines.push(`Backlog: ${label(handle)} (${label(id)})`);
  }
  return html ? '<!doctype html><html lang="en"><meta charset="utf-8"><title>Daily Grunt audit</title><h1>Daily Grunt audit</h1>' +
    lines.map(line => '<p>' + escape(line) + '</p>').join('\n') + '</html>' : lines.join('\n');
}
