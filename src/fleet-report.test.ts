import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { fleetQueries, normalizeFleet, renderAudit } from './fleet-report.js';
import { buildRecoveryAudit } from './recovery-audit.js';

const day = '2026-11-01';
const start = day + 'T00:00:00.000Z';
const end = '2026-11-02T00:00:00.000Z';
const empty = { start, end, heartbeats: [], routes: [] };

// Run the grouping and date predicates against duplicate snapshots from both senders.
it('deduplicates counters before summing by route and counts each heartbeat install once', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.function('toDateTime', (date, zone) => {
      expect(zone).toBe('UTC');
      return Date.parse(String(date).replace(' ', 'T') + 'Z') / 1000;
    });
    db.function('toFloat', n => n);
    const counters = ['ok', 'failed', 'quota', 'auth', 'signup_ok', 'signup_failed', 'ok_tool', 'tool_fault', 'transient_fail'];
    db.exec('CREATE TABLE events(event, timestamp, distinct_id, "$insert_id", version, route, ' + counters.join(',') + ')');
    const write = db.prepare('INSERT INTO events VALUES (' + Array(6 + counters.length).fill('?').join(',') + ')');
    const midnight = Date.parse(start) / 1000;
    function row(event: string, id: string, snapshot: string, ok: number, failed: number, at = midnight) {
      write.run(event, at, id, snapshot, 'v1', 'alpha', ok, failed, 0, 0, 0, 0, 0, 0, 0);
    }
    row('daemon_heartbeat', 'a', 'hb', 0, 0);
    row('daemon_heartbeat', 'a', 'hb', 0, 0);
    row('daemon_heartbeat', 'b', 'hb', 0, 0);
    for (const schema of ['route_daily_summary', 'route_bucket_summary']) {
      row(schema, 'a', 'one', 2, 1);
      row(schema, 'a', 'one', 4, 1);
      row(schema, 'a', 'two', 3, 0);
      row(schema, 'b', 'one', 1, 0);
      row(schema, 'a', 'outside', 100, 0, midnight + 86400);
    }
    const raw = Object.fromEntries(Object.entries(fleetQueries(day)).map(([name, payload]) => {
      const statement = db.prepare(payload.query.query.replaceAll('properties.$insert_id', '"$insert_id"').replaceAll('properties.', ''));
      const columns = statement.columns().map(c => c.name);
      const results = statement.all().map(r => columns.map(c => r[c]));
      return [name, { columns, results }];
    }));
    const fleet = normalizeFleet(day, raw);
    expect(fleet.heartbeats).toEqual([{ version: 'v1', installs: 2 }]);
    expect(fleet.routes).toMatchObject([
      { event: 'route_bucket_summary', ok: 8, failed: 1, ok_tool: 0 },
      { event: 'route_daily_summary', ok: 8, failed: 1, ok_tool: null, transient_fail: null, tool_fault: null }
    ]);
    expect(normalizeFleet(day, fleet)).toEqual(fleet);
    expect(() => normalizeFleet('2026-11-02', raw)).toThrow();
  } finally { db.close(); }
});

it.each([true, false])('labels Eastern and UTC windows independently and explains missing coverage (HTML %s)', html => {
  const recovery = buildRecoveryAudit([], { since: Date.parse(day + 'T04:00:00Z'), until: Date.parse('2026-11-02T05:00:00Z') });
  const render = (fleet: boolean, local: boolean) => renderAudit(day, fleet ? empty : undefined, { 'repair-fleet': 'task-id' }, local ? recovery : undefined, html);
  expect(render(false, true)).toContain('repair-fleet (task-id)');
  expect(render(false, true)).toContain('local diagnostics only (America/New_York)');
  expect(render(false, true)).not.toContain('PostHog UTC window');
  expect(render(true, false)).not.toContain('America/New_York');
  expect(render(true, true)).toContain('Local diagnostics (America/New_York)');
  expect(render(true, true)).toContain('PostHog UTC window: ' + start);
  for (const term of ['anonymous', 'runtime versions', 'per-route', 'hostnames', 'cancelled', 'unfinished', 'installation-hours', 'unsent buckets'])
    expect(render(true, false)).toContain(term);
});

it('rejects invalid dates, partial results, invalid counts and mismatched normalized windows', () => {
  expect(() => fleetQueries('2026-02-31')).toThrow();
  expect(() => normalizeFleet(day, { ...empty, end: start })).toThrow();
  expect(() => normalizeFleet(day, { heartbeats: { hasMore: true, results: [] } })).toThrow();
  expect(() => normalizeFleet(day, { ...empty, heartbeats: [{ version: 'v', installs: -1 }] })).toThrow();
});

it('escapes report data in HTML', () => {
  const fleet = { ...empty, heartbeats: [{ version: '<script>', installs: 1 }] };
  const html = renderAudit(day, fleet, { '<img>': 'confirmed' }, undefined, true);
  expect(html).toContain('&lt;script&gt;');
  expect(html).toContain('&lt;img&gt;');
  expect(html).not.toContain('<script>');
});

it('preserves request and attempt timing evidence in local-only HTML', () => {
  const recovery = buildRecoveryAudit([], { since: Date.parse(day + 'T04:00:00Z'), until: Date.parse('2026-11-02T05:00:00Z') });
  recovery.slowest.push({
    requestId: '<request>', runtimeVersion: 'fixture', elapsedMs: 7200, failedMs: 4000, recovered: true,
    firstUsableMs: 7100, acceptedMs: 7000, attempts: [{ source: 'test', startedMs: 100, endedMs: 4100,
      durationMs: 4000, outcome: 'failed', failure: null, failureObservedMs: 3000, replaySafeMs: 3500,
      replayBlockedMs: null, firstEligibleMs: 0 }]
  });
  const html = renderAudit(day, undefined, {}, recovery, true);
  for (const evidence of ['&lt;request&gt;', 'First usable output 7.10 s', 'accepted at 7.00 s',
    'eligible at 0.00 s', 'dispatched at 0.10 s', 'finished at 4.10 s',
    'Failure observed by 3.00 s', 'Known safe to replay at 3.50 s']) expect(html).toContain(evidence);
});
