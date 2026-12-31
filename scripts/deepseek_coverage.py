#!/usr/bin/env python3
"""Measure observed DeepSeek V4.1 Flash coverage on one installation, offline.

Run with Python 3.10+ and SQLite JSON support:
  python3 scripts/deepseek_coverage.py ~/.config/milo/diagnostics.db --timezone America/New_York
  python3 -m unittest discover -s scripts -p test_deepseek_coverage.py

A coding request starts on a known coding client (src/local/api.ts). Caller labels
are self-reported. Count logical requests by start date, including failures and
cancellations. Only the serving route on request.finish establishes model credit.
The separate response counter requires one matching, successful attempt
with an explicit response model field. Even this can be an alias or echo.
Routing labels cannot establish physical model identity or task success.
A covered day requires every observed coding request to complete on target.
Exclude the first and last active dates from the day fraction. Even interior
dates may have missing events, as retention and writes can lose entire traces.
A turn ID is not a session ID. The journal cannot establish session boundaries.
"""
import argparse
import json
import re
import sqlite3
from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

CALLERS = {"claude-code", "codex", "pi", "opencode", "beeline"}
# Mirror modelKey in src/model-gate.ts, as used for preferred routing.
OFFER_LABELS = re.compile(
    r"(?:-(?:free|eco|economy|tee|batch|starter|gatewayai|"
    r"(?:20[0-9]{2}-?)?(?:0[1-9]|1[0-2])-?(?:0[1-9]|[12][0-9]|3[01])))+$"
)


def target(model):
    if not isinstance(model, str):
        return False
    key = re.sub(r"_v[0-9]+(?:[.][0-9]+)+$", "", model.rsplit("/", 1)[-1].lower())
    key = re.sub(r"[^a-z0-9]+", "-", key).strip("-")
    key = re.sub(r"^([a-z][a-z0-9]*)-\1-", r"\1-", key)
    return OFFER_LABELS.sub("", key) == "deepseek-v4-1-flash"


def usage_counts():
    return Counter(input_tokens=0, output_tokens=0, unknown_input=0, unknown_output=0)


# Match diagnosticRuntimeBuild and diagnosticRoutingPolicies in diagnostic-types.ts.
POLICIES = {
    "baseline", "preferred-model-v1", "preferred-coverage-v1", "preferred-resume-v1", "completion-prediction-v1",
    "throttle-preference-v1", "supply-v1", "stream-stall-v1", "verified-v1", "task-cost-v1",
    "cost-shadow-v1", "adaptive-capacity-v1", "adaptive-capacity-v1+cost-shadow-v1",
    "quota-wait-v1", "quota-wait-v1+cost-shadow-v1",
} | {base + wait + cost
     for base in ("recovery-v1", "recovery-shadow-v1", "adaptive-capacity-v2")
     for wait in ("", "+quota-wait-v1") for cost in ("", "+cost-shadow-v1")}
LIFECYCLE = "('request.start','request.finish','attempt.finish','attempt.start')"


def cohort_info(build, policy):
    if build is None and policy is None:
        return dict(label="legacy", runtime_build=None, routing_policy=None)
    if (isinstance(build, str) and re.fullmatch("[a-f0-9]{64}", build)
            and isinstance(policy, str) and policy in POLICIES):
        return dict(label="labelled", runtime_build=build, routing_policy=policy)
    # Never echo partial or unrecognised values from the journal.
    return dict(label="invalid", runtime_build=None, routing_policy=None)


def cohort_filter(column):
    # Distinguish genuinely absent legacy fields from explicit JSON nulls.
    return f"""((:build IS NULL AND json_type({column},'$.runtimeBuild') IS NULL
                 AND json_type({column},'$.routingPolicy') IS NULL) OR
                (json_extract({column},'$.runtimeBuild')=:build
                 AND json_extract({column},'$.routingPolicy')=:policy))"""


def inventory(db):
    counts = {}
    columns = {row[1] for row in db.execute("PRAGMA table_info(diagnostic_events)")}
    event_type = "type" if "type" in columns else "json_extract(data,'$.type')"
    queries = [("events", "diagnostic_events", "data", event_type, "count(*)")]
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='diagnostic_metric_hours'").fetchone():
        queries.append(("hourly", "diagnostic_metric_hours", "series",
                        "json_extract(series,'$.type')", "sum(json_extract(data,'$.count'))"))
    for name, table, column, kind, measure in queries:
        for build, policy, event, n in db.execute(f"""
            SELECT CASE WHEN json_type({column},'$.runtimeBuild') IS NOT NULL
                        THEN coalesce(json_extract({column},'$.runtimeBuild'),'') END,
                   CASE WHEN json_type({column},'$.routingPolicy') IS NOT NULL
                        THEN coalesce(json_extract({column},'$.routingPolicy'),'') END,
                   {kind}, {measure}
              FROM {table}
             WHERE json_valid({column}) AND {kind} IN {LIFECYCLE} AND json_extract({column},'$.kind')='user'
             GROUP BY 1,2,3"""):
            info = cohort_info(build, policy)
            key = info["label"], info["runtime_build"], info["routing_policy"]
            counts.setdefault(key, dict(**info, events=Counter(), hourly=Counter()))[name][event] += n
    return [counts[k] for k in sorted(counts)]


def select_cohort(db, runtime_build, routing_policy):
    options = inventory(db)
    if runtime_build is None and routing_policy is None:
        if len(options) > 1:
            raise ValueError("Mixed cohorts. Use --list-cohorts and select --runtime-build and --routing-policy")
        if options and options[0]["label"] == "invalid":
            raise ValueError("Invalid or partial runtime labels")
        if options:
            runtime_build, routing_policy = options[0]["runtime_build"], options[0]["routing_policy"]
    elif cohort_info(runtime_build, routing_policy)["label"] != "labelled":
        raise ValueError("Supply both a valid --runtime-build and --routing-policy")
    elif not any(o["runtime_build"] == runtime_build and o["routing_policy"] == routing_policy for o in options):
        raise ValueError("Unknown runtime build and routing policy. Use --list-cohorts")
    return dict(build=runtime_build, policy=routing_policy)


def run_cli(parser, action, *, mode_group=None):
    parser.add_argument("--runtime-build", help="Full 64-character lowercase build digest")
    parser.add_argument("--routing-policy", help="Exact routing policy for that build")
    (mode_group or parser).add_argument("--list-cohorts", action="store_true", help="List user lifecycle counts without capturing")
    args = parser.parse_args()
    try:
        if args.list_cohorts:
            if args.runtime_build is not None or args.routing_policy is not None:
                parser.error("--list-cohorts cannot be combined with cohort filters")
            with closing(sqlite3.connect(args.database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                db.execute("BEGIN")
                result = dict(scope="User lifecycle counts by build and policy. Hourly history can outlast events.",
                              cohorts=inventory(db))
        else:
            result = action(args)
        print(json.dumps(result, indent=2))
    except (sqlite3.Error, ZoneInfoNotFoundError, ValueError) as error:
        parser.error(str(error))


# Only project the metadata needed for aggregation. Never emit trace identifiers.
EVENTS = f"""
SELECT request_id, at, type, outcome, source,
       json_extract(data,'$.actor') actor, json_extract(data,'$.caller') caller,
       json_extract(data,'$.endpoint') endpoint, json_extract(data,'$.model') model,
       json_extract(data,'$.httpStatus') status, json_extract(data,'$.errorCode') error,
       json_extract(data,'$.failureReason') failure,
       json_extract(data,'$.modelEvidence') evidence,
       json_extract(data,'$.usableOutputObserved') usable,
       CASE WHEN json_type(data,'$.inputTokens') = 'integer'
            THEN json_extract(data,'$.inputTokens') END input,
       CASE WHEN json_type(data,'$.outputTokens') = 'integer'
            THEN json_extract(data,'$.outputTokens') END output,
       CASE WHEN json_type(data,'$.cachedInputTokens') = 'integer'
            THEN json_extract(data,'$.cachedInputTokens') END cached
FROM diagnostic_events
WHERE type IN ('request.start','request.finish','attempt.finish')
  AND json_extract(data,'$.kind') = 'user'
  AND {cohort_filter("data")}
ORDER BY request_id, at
"""


def classify(start, finish):
    if finish["at"] < start["at"] or finish["actor"] == "worker":
        return "ambiguous"
    if finish["outcome"] == "cancelled":
        return "cancelled"
    if finish["outcome"] != "passed" or finish["error"] or (
        finish["status"] is not None and not 200 <= finish["status"] < 300
    ):
        return "quota_failure" if finish["error"] == "quota" else "failed"
    if finish["failure"] or finish["usable"] == 0:
        return "incomplete"
    if not finish["source"] or not finish["model"]:
        return "unattributed"
    return "target" if target(finish["model"]) else "other"


def fraction(n, total):
    return {"count": n, "total": total, "fraction": n / total if total else None}


def evidence_bounds(count, total, unresolved):
    """Treat all unresolved labels as absent, then as present. This is a sensitivity range."""
    return dict(count=count, total=total, unresolved=unresolved,
                lower=count / total if total else None,
                upper=(count + unresolved) / total if total else None)


def report(path, timezone="UTC", runtime_build=None, routing_policy=None):
    zone = ZoneInfo(timezone)

    def date(row):
        return datetime.fromtimestamp(row["at"] / 1000, zone).date().isoformat()

    traces = defaultdict(list)
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN")
        cohort = select_cohort(db, runtime_build, routing_policy)
        for row in db.execute(EVENTS, cohort):
            traces[row["request_id"]].append(row)

    days = defaultdict(Counter)
    evidence = Counter(response=0, adapter=0, dispatch=0, mixed=0, unknown=0, unmatched=0)
    named, unresolved = Counter(), Counter()
    orphans = Counter()
    excluded = 0
    callers = Counter()
    times = []
    usage = {key: usage_counts() for key in ("target", "other")}
    day_usage = defaultdict(usage_counts)
    for trace in traces.values():
        starts = [r for r in trace if r["type"] == "request.start"]
        finishes = [r for r in trace if r["type"] == "request.finish"]
        if not starts:
            orphans.update(date(r) for r in finishes if r["actor"] != "worker")
            continue
        coding = [s for s in starts if s["actor"] == "client" and s["caller"] in CALLERS
                  and s["endpoint"] in {"chat", "messages", "responses"}]
        if not coding:
            excluded += 1
            continue
        start = coding[0]
        callers[start["caller"]] += 1
        times.append(start["at"])
        if len(starts) != 1 or len(finishes) > 1:
            result = "ambiguous"
        elif not finishes:
            result = "missing_finish"
        else:
            result = classify(start, finishes[0])
        day = date(start)
        days[day][result] += 1
        if result not in usage:
            continue
        # Attempts are evicted independently. Never borrow usage from a retry,
        # sum multiple winners or infer zero from an absent counter.
        finish = finishes[0]
        passed = [r for r in trace if r["type"] == "attempt.finish" and r["outcome"] == "passed"]
        matching = [r for r in passed if r["source"] == finish["source"] and r["model"] == finish["model"]
                    and start["at"] <= r["at"] <= finish["at"]]
        if result == "target":
            # Never elevate an inferred label on the strength of a different attempt.
            origin = "unmatched"
            if len(passed) == len(matching) == 1:
                raw = matching[0]["evidence"]
                origin = raw if raw in ("response", "adapter", "dispatch", "mixed") else "unknown"
            evidence[origin] += 1
            if origin == "response":
                named[day] += 1
            elif origin in ("unknown", "unmatched"):
                unresolved[day] += 1
        for field in ("input", "output"):
            value = matching[0][field] if len(matching) == 1 else None
            if isinstance(value, int) and value >= 0:
                metric, amount = field + "_tokens", value
            else:
                metric, amount = "unknown_" + field, 1
            usage[result][metric] += amount
            day_usage[day][metric] += amount

    dates = sorted(days)
    totals = Counter()
    daily = []
    histogram = {"interior": Counter(), "boundary": Counter()}
    covered = named_days = unresolved_days = 0
    for day in dates:
        counts = days[day]
        totals.update(counts)
        boundary = day in (dates[0], dates[-1])
        all_target = counts["target"] == counts.total() and not orphans[day]
        covered += int(all_target and not boundary)
        if all_target and not boundary:
            if named[day] == counts.total():
                named_days += 1
            elif named[day] + unresolved[day] == counts.total():
                unresolved_days += 1
        volume = day_usage[day]
        tokens = volume["input_tokens"] + volume["output_tokens"]
        completed = counts["target"] + counts["other"]
        unknown = volume["unknown_input"] + volume["unknown_output"]
        bucket = "unreported" if unknown == 2 * completed else str(tokens // 1_000_000)
        histogram["boundary" if boundary else "interior"][bucket] += 1
        daily.append(dict(date=day, boundary=boundary, requests=counts.total(),
                          reported_completion_usage=volume,
                          outcomes=counts, orphan_finishes=orphans[day],
                          target_named_in_response=named[day], unresolved_target_labels=unresolved[day],
                          covered=None if boundary else all_target))
    return dict(
        cohort=cohort_info(**cohort),
        scope="One retained build and policy cohort. Client labels may include automation.",
        timezone=timezone,
        first_start=datetime.fromtimestamp(min(times) / 1000, zone).isoformat() if times else None,
        last_start=datetime.fromtimestamp(max(times) / 1000, zone).isoformat() if times else None,
        observed_active_days=fraction(covered, max(0, len(dates) - 2)),
        day_rule="All coding requests on target. First and last active dates excluded. Retention can hide traffic.",
        sessions=None, session_gap="No session identifier or end marker in diagnostics.",
        observed_requests=fraction(totals["target"], totals.total()),
        target_model_evidence=evidence,
        target_named_in_response=evidence_bounds(evidence["response"], totals.total(), unresolved.total()),
        days_named_in_response=evidence_bounds(named_days, max(0, len(dates) - 2), unresolved_days),
        evidence_rule="One passed attempt matching the final source and label, with an explicit response model field. "
                      "Aliases can echo the request. Bounds treat unknown and unmatched target labels as absent "
                      "then present. Neither outcome confirms the underlying model.",
        outcomes=totals, callers=callers, reported_completion_usage=usage,
        excluded_requests=excluded, unmatched_user_finishes=orphans.total(),
        daily_token_histogram=histogram,
        histogram_rule="Days by floor of reported input + output in millions across target and other completions. "
                       "Partial counts are lower bounds. No estimate for missing usage or failed requests.",
        daily=daily,
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("database", type=Path)
    parser.add_argument("--timezone", default="UTC", help="IANA time zone for coding dates (default UTC)")
    run_cli(parser, lambda args: report(args.database, args.timezone, args.runtime_build, args.routing_policy))
