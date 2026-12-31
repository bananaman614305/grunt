#!/usr/bin/env python3
"""Capture one local snapshot or read aggregate coding-day evidence from an existing archive.

Run every few hours, and after midnight, using the same private state file:
  python3 scripts/retain_deepseek_days.py ~/.config/milo/diagnostics.db days.sqlite --timezone America/New_York

Read an archive without capturing or changing the recorded time zone:
  python3 scripts/retain_deepseek_days.py days.sqlite --report-only --timezone UTC

The first and latest observed dates are partial. For intervening dates compare
the union of captured user lifecycle events against the daemon's hourly counts.
Metric overflow, recorded drops and unexplained gaps disqualify dates. Neither
journal detects activity outside the daemon or all unrecorded writes. A later
snapshot can revise an earlier result. Keep the state file private. It retains
hashed identifiers, timestamps and classifications until deleted.
"""
import argparse
import hashlib
import json
import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

if __package__:
    from .deepseek_coverage import (CALLERS, LIFECYCLE, classify, cohort_filter, cohort_info,
                                    fraction, run_cli, select_cohort)
else:
    from deepseek_coverage import (CALLERS, LIFECYCLE, classify, cohort_filter, cohort_info,
                                   fraction, run_cli, select_cohort)

HOUR = 3600000
QUERY = f"""
SELECT id, request_id, at, type, outcome, source,
       json_extract(data,'$.actor') actor, json_extract(data,'$.caller') caller,
       json_extract(data,'$.endpoint') endpoint, json_extract(data,'$.model') model,
       json_extract(data,'$.modelEvidence') evidence,
       json_extract(data,'$.httpStatus') status, json_extract(data,'$.errorCode') error,
       json_extract(data,'$.failureReason') failure, json_extract(data,'$.usableOutputObserved') usable
FROM diagnostic_events WHERE type IN {LIFECYCLE} AND json_extract(data,'$.kind')='user'
  AND {cohort_filter("data")}
"""


def digest(value):
    return hashlib.sha256(value.encode()).digest()


def _capture(db, state, timezone, cohort):
    stream = digest(db.execute("SELECT value FROM diagnostic_meta WHERE key='stream_id'").fetchone()[0])
    now = db.execute(f"""SELECT max(at) FROM diagnostic_events
        WHERE json_extract(data,'$.kind')='user' AND type IN {LIFECYCLE}
          AND {cohort_filter("data")}""", cohort).fetchone()[0]
    if now is None:
        raise ValueError("No retained user lifecycle events for this cohort")
    drops = db.execute("""SELECT coalesce(sum(value),0) FROM diagnostic_metric_meta
                          WHERE key IN ('dropped_events','dropped_late_events')""").fetchone()[0]
    state.executescript("""
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS cohort(build TEXT, policy TEXT);
        CREATE TABLE IF NOT EXISTS baseline(stream BLOB, timezone TEXT, first INTEGER,
                                            latest INTEGER, drops INTEGER);
        CREATE TABLE IF NOT EXISTS events(id BLOB PRIMARY KEY, trace BLOB, at INTEGER,
                                          type TEXT, coding INTEGER, result TEXT, orca INTEGER);
        CREATE TABLE IF NOT EXISTS gaps(first INTEGER, last INTEGER, reason TEXT,
                                        PRIMARY KEY(first,last,reason));
    """)
    old = state.execute("SELECT * FROM baseline").fetchone()
    selected = state.execute("SELECT build,policy FROM cohort").fetchall()
    pair = (cohort["build"], cohort["policy"])
    if old and selected != [pair]:
        raise ValueError("Different or unscoped archive. Choose a new archive for this cohort")
    if not old:
        if selected or state.execute("SELECT 1 FROM events LIMIT 1").fetchone():
            raise ValueError("Choose a fresh archive for this cohort")
        state.execute("INSERT INTO cohort VALUES(?,?)", pair)
        state.execute("INSERT INTO baseline VALUES(?,?,?,?,?)", (stream, timezone, now, now, drops))
    elif old[:2] != (stream, timezone) or old[3] > now:
        raise ValueError("Use the same diagnostics stream, time zone and chronological order")
    first, previous, prior_drops = old[2:] if old else (now, now, drops)

    def gap(start, end, reason):
        state.execute("INSERT OR IGNORE INTO gaps VALUES(?,?,?)", (start, end, reason))

    if drops != prior_drops:
        gap(previous, now, "diagnostic_drops")
    # Match labels in memory. Persist only the outcome class, even when an
    # attempt and its final request become visible in different snapshots.
    visible = list(db.execute(QUERY, cohort))

    def identity(row):
        return row["request_id"], row["source"], row["model"]

    targets = {identity(r) for r in visible
               if r["type"] == "request.finish" and classify(r, r) == "target"}
    for row in visible:
        coding = (row["actor"] == "client" and row["caller"] in CALLERS
                  and row["endpoint"] in {"chat", "messages", "responses"})
        # The start may be in an earlier snapshot. Check ordering at report time.
        result = classify(row, row) if row["type"] == "request.finish" else None
        if row["type"] == "attempt.finish":
            if row["outcome"] in ("failed", "cancelled", "skipped"):
                result = "not_passed"
            elif row["outcome"] != "passed":
                result = None
            elif row["evidence"] == "response" and classify(row, row) == "target":
                result = "named_target" if identity(row) in targets else "pending_match"
            else:
                result = "passed"
        orca = row["source"].lower() == "orcarouter" if row["source"] else None
        state.execute("INSERT OR IGNORE INTO events VALUES(?,?,?,?,?,?,?)",
                      (digest(row["id"]), digest(row["request_id"]), row["at"],
                       row["type"], coding, result, orca))
        if result == "named_target":
            state.execute("UPDATE events SET result='named_target' WHERE id=? AND result='pending_match'",
                          (digest(row["id"]),))

    # Eviction is priority-based. Overlapping sequence ranges alone prove nothing.
    floor = db.execute(f"""SELECT min(hour) FROM diagnostic_metric_hours
        WHERE json_extract(series,'$.kind')='user' AND json_extract(series,'$.type') IN {LIFECYCLE}
          AND {cohort_filter("series")}""", cohort).fetchone()[0]
    if floor is None:
        raise ValueError("Hourly diagnostics unavailable")
    if floor > previous:
        gap(previous, floor - 1, "expired_metrics")
    since = max(first // HOUR * HOUR, floor)
    expected = Counter()
    for hour, kind, count in db.execute(f"""
        SELECT hour,json_extract(series,'$.type'),sum(json_extract(data,'$.count'))
        FROM diagnostic_metric_hours WHERE hour>=:since AND
        (json_extract(series,'$.type')='overflow' OR
         (json_extract(series,'$.kind')='user' AND json_extract(series,'$.type') IN {LIFECYCLE}
          AND {cohort_filter("series")}))
        GROUP BY 1,2""", dict(**cohort, since=since)):
        expected[hour, kind] = count
    for hour, kind, count in state.execute("""
        SELECT at/?*?,type,count(*) FROM events WHERE at>=? GROUP BY 1,2""", (HOUR, HOUR, since)):
        expected[hour, kind] -= count
    for (hour, kind), difference in expected.items():
        if difference:
            gap(hour, hour + HOUR - 1, kind)
    state.execute("UPDATE baseline SET latest=?, drops=?", (now, drops))


def report(state, *, timezone=None):
    records = state.execute("SELECT timezone,first,latest,drops FROM baseline").fetchmany(2)
    cohorts = state.execute("SELECT build,policy FROM cohort").fetchmany(2)
    if len(records) != 1 or len(cohorts) != 1:
        raise ValueError("Expected an initialized archive for one build and policy")
    saved_zone, first, latest, drops = records[0]
    if timezone is None:
        timezone = saved_zone
    zone = ZoneInfo(timezone)

    def day(at):
        return datetime.fromtimestamp(at / 1000, zone).date()

    gaps = defaultdict(set)
    for start, end, reason in state.execute("SELECT * FROM gaps"):
        date = day(start)
        while date <= day(end):
            gaps[date].add(reason)
            date += timedelta(days=1)
    traces = defaultdict(list)
    for trace, at, kind, coding, result, orca in state.execute(
            "SELECT trace,at,type,coding,result,orca FROM events ORDER BY at"):
        traces[trace].append((at, kind, coding, result, orca))
    counts = defaultdict(Counter)
    named = Counter()
    routes = defaultdict(set)
    for rows in traces.values():
        starts = [r for r in rows if r[1] == "request.start"]
        finishes = [r for r in rows if r[1] == "request.finish"]
        if not starts:
            for r in rows:
                gaps[day(r[0])].add("orphan_event")
            continue
        if not any(r[2] for r in starts):
            continue
        date = day(starts[0][0])
        if len(starts) != 1 or len(finishes) > 1 or rows[0][0] < starts[0][0]:
            result = "ambiguous"
        else:
            result = finishes[0][3] if finishes else "missing_finish"
        counts[date][result] += 1
        attempts = [r[4] for r in rows if r[1].startswith("attempt.")]
        routes[date].update(attempts or [None])
        routes[date].update(r[4] for r in finishes if r[4] is not None)
        if result in {"ambiguous", "missing_finish"} or any(
                date <= gap_date <= day(rows[-1][0]) for gap_date in gaps):
            routes[date].add(None)
        elif result == "target":
            # Treat unclassified legacy attempts as possible winners. A
            # second success, even in a different snapshot, rules out proof.
            winners = [r for r in rows if r[1] == "attempt.finish" and r[3] != "not_passed"]
            if (len(winners) == 1 and winners[0][3] == "named_target"
                    and starts[0][0] <= winners[0][0] <= finishes[0][0]):
                named[date] += 1

    daily = []
    for date in sorted(counts.keys() | gaps.keys()):
        outcomes = counts[date]
        reasons = sorted(gaps[date])
        if not day(first) < date < day(latest):
            reasons.append("boundary")
        if not outcomes:
            reasons.append("no_coding_starts")
        observed = routes[date]
        used = True if True in observed else False if observed == {False} else None
        daily.append(dict(date=date.isoformat(), excluded=reasons, requests=outcomes.total(),
                          outcomes=outcomes, orcarouter_observed=used, target_named_in_response=named[date],
                          covered=None if reasons else outcomes["target"] == outcomes.total()))
    eligible = [d for d in daily if not d["excluded"]]
    without = [d for d in eligible if d["orcarouter_observed"] is False]
    cohort = cohort_info(*cohorts[0])
    return dict(timezone=timezone, recorded_drops=drops, cohort=cohort,
                baseline=datetime.fromtimestamp(first / 1000, zone).isoformat(),
                latest=datetime.fromtimestamp(latest / 1000, zone).isoformat(),
                scope="One build and policy cohort. Clients can be automated. Drops and metric overflow "
                      "are journal-wide. No observed OrcaRouter use differs from disabling that route.",
                days=fraction(sum(d["covered"] for d in eligible), len(eligible)),
                days_named_in_response=fraction(
                    sum(d["requests"] == d["target_named_in_response"] for d in eligible), len(eligible)),
                days_without_observed_orcarouter=fraction(sum(d["covered"] for d in without), len(without)),
                daily=daily)


def read_archive(path, timezone=None):
    """Regroup a single consistent snapshot without writing to the archive or journal."""
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as state:
        state.execute("BEGIN")
        return report(state, timezone=timezone)


def snapshot(source, archive, timezone, runtime_build=None, routing_policy=None):
    ZoneInfo(timezone)
    if archive is None:
        raise ValueError("Supply a private archive path to capture")
    if archive.exists() and source.samefile(archive):
        raise ValueError("Choose a separate private state file")
    with closing(sqlite3.connect(source.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        cohort = select_cohort(db, runtime_build, routing_policy)
        if not archive.exists():
            archive.touch(mode=0o600, exist_ok=False)
        with closing(sqlite3.connect(archive)) as state, state:
            _capture(db, state, timezone, cohort)
            return report(state)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("database", type=Path, help="Local journal, or an archive with --report-only")
    parser.add_argument("archive", type=Path, nargs="?")
    parser.add_argument("--timezone", help="Defaults to UTC for capture or the stored time zone for reports")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--report-only", action="store_true", help="Read the existing archive without capturing")

    def main(args):
        if args.report_only:
            if args.archive is not None or args.runtime_build is not None or args.routing_policy is not None:
                parser.error("--report-only takes one archive and no cohort filters")
            return read_archive(args.database, args.timezone)
        return snapshot(args.database, args.archive, "UTC" if args.timezone is None else args.timezone,
                        args.runtime_build, args.routing_policy)

    run_cli(parser, main, mode_group=mode)
