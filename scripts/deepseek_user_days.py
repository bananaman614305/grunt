"""Count complete DeepSeek coding days with equal weight per participant, offline."""
import argparse
import json
import sqlite3
from datetime import date
from pathlib import Path
from statistics import mean

if __package__:
    from .deepseek_coverage import cohort_info, fraction
    from .retain_deepseek_days import read_archive
else:
    from deepseek_coverage import cohort_info, fraction
    from retain_deepseek_days import read_archive

STUDY = ("schema", "build", "policy", "clock", "first", "last", "low", "high")
COUNTS = ("days", "covered", "requests", "target", "excluded", "outside_volume",
          "without_orca", "without_orca_covered", "unknown_orca")


def require(ok):
    if not ok:
        raise ValueError("Invalid or incompatible participant report")


def validate(r):
    require(isinstance(r, dict) and type(r.get("schema")) is int and r["schema"] in (1, 2))
    keys = STUDY + COUNTS + (("attribution", "unconfirmed") if r["schema"] == 2 else ())
    require(set(r) == set(keys) and r["clock"] in ("archive", "UTC"))
    require(cohort_info(r["build"], r["policy"])["label"] == "labelled")
    for key in ("first", "last"):
        require(isinstance(r[key], str) and date.fromisoformat(r[key]).isoformat() == r[key])
    low, high = r["low"], r["high"]
    require(type(low) is int and 1 <= low and (high is None or type(high) is int and high >= low))
    require(all(type(r[k]) is int and 0 <= r[k] < 2**63 for k in COUNTS))
    n, passed = r["days"], r["covered"]
    span = (date.fromisoformat(r["last"]) - date.fromisoformat(r["first"])).days + 1
    require(span > 0 and n + r["excluded"] + r["outside_volume"] <= span)
    require(passed <= n and r["without_orca"] + r["unknown_orca"] <= n)
    require(max(0, passed + r["without_orca"] - n) <= r["without_orca_covered"] <= min(passed, r["without_orca"]))
    require(n * low <= r["requests"] and (high is None or r["requests"] <= n * high))
    require(n or r["requests"] == 0)
    # A covered day must contribute only target requests. Every other day must have a miss.
    require(passed * low <= r["target"] <= r["requests"] - (n - passed))
    misses = r["requests"] - r["target"]
    require((n != passed or misses == 0) and (high is None or misses <= (n - passed) * high))
    if r["schema"] == 2:
        require(r["attribution"] == "response" and type(r["unconfirmed"]) is int
                and 0 <= r["unconfirmed"] <= misses)


def participant(report, first, last, low=1, high=None, *, utc=False, response_only=False):
    """Project a local archive report to study settings and counts."""
    cohort = report["cohort"]
    require(cohort["label"] == "labelled" and (not utc or report["timezone"] == "UTC"))
    r = dict(schema=1, build=cohort["runtime_build"], policy=cohort["routing_policy"],
             clock="UTC" if utc else "archive", first=first, last=last, low=low, high=high,
             **dict.fromkeys(COUNTS, 0))
    if response_only:
        r.update(schema=2, attribution="response", unconfirmed=0)
    validate(r)
    for d in report["daily"]:
        if not first <= d["date"] <= last:
            continue
        if d["excluded"]:
            r["excluded"] += 1
            continue
        size = d["requests"]
        if size < low or (high is not None and size > high):
            r["outside_volume"] += 1
            continue
        target = d["outcomes"].get("target", 0)
        require(d["covered"] is (size == target))
        if response_only:
            named = d["target_named_in_response"]
            require(type(named) is int and 0 <= named <= target)
            r["unconfirmed"] += target - named
            target = named
        covered = size == target
        r["requests"] += size
        r["target"] += target
        r["days"] += 1
        r["covered"] += covered
        if d["orcarouter_observed"] is False:
            r["without_orca"] += 1
            r["without_orca_covered"] += covered
        elif d["orcarouter_observed"] is None:
            r["unknown_orca"] += 1
    validate(r)
    return r


def combine(reports, min_days=1, *, min_day_percent=None):
    require(reports and type(min_days) is int and min_days >= 1)
    if min_day_percent is not None:
        require(type(min_day_percent) is int and 1 <= min_day_percent <= 100)
    for row in reports:
        validate(row)
        require(all(row[k] == reports[0][k] for k in STUDY))
    users = [r for r in reports if r["days"] >= min_days]
    n = len(users)

    def total(k):
        return sum(r[k] for r in users)

    result = dict(
        study={k: reports[0][k] for k in STUDY}, min_days=min_days,
        participants=len(reports), users=n, excluded_users=len(reports) - n,
        excluded_observed_days=sum(r["excluded"] for r in reports),
        days_outside_volume=sum(r["outside_volume"] for r in reports),
        days_below_minimum=sum(r["days"] for r in reports) - total("days"),
        mean_user_day_fraction=mean(r["covered"] / r["days"] for r in users) if n else None,
        users_covering_all_eligible_days=fraction(sum(r["days"] == r["covered"] for r in users), n),
        users_covering_any_eligible_day=fraction(sum(r["covered"] > 0 for r in users), n),
        days=fraction(total("covered"), total("days")),
        requests=fraction(total("target"), total("requests")),
        days_without_observed_orcarouter=fraction(total("without_orca_covered"), total("without_orca")),
        unknown_orcarouter_days=total("unknown_orca"),
    )
    if reports[0]["schema"] == 2:
        result["study"]["attribution"] = "response"
        result["unconfirmed_target_requests"] = total("unconfirmed")
    if min_day_percent is not None:
        met = sum(100 * r["covered"] >= min_day_percent * r["days"] for r in users)
        result.update(min_day_percent=min_day_percent, users_meeting_day_target=fraction(met, n))
    return result


def read_reports(files):
    seen, reports = set(), []
    for path in files:
        stat = path.stat()
        key = stat.st_dev, stat.st_ino
        require(key not in seen and path.is_file() and stat.st_size <= 4096)
        seen.add(key)
        reports.append(json.loads(path.read_text(encoding="utf-8")))
    return reports


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    export = modes.add_parser("summarize", help="Read one participant's private archive")
    export.add_argument("archive", type=Path)
    export.add_argument("--first", required=True, help="First study date (YYYY-MM-DD)")
    export.add_argument("--last", required=True, help="Last study date, inclusive")
    export.add_argument("--min-starts", type=int, default=1)
    export.add_argument("--max-starts", type=int)
    export.add_argument("--utc", action="store_true", help="Use UTC instead of each archive's original time zone")
    export.add_argument("--response-only", action="store_true",
                        help="Require a matching successful attempt that explicitly named the target in its response")
    pool = modes.add_parser("combine", help="Use one consented count report per participant")
    pool.add_argument("files", nargs="+", type=Path)
    pool.add_argument("--min-days", type=int, default=1)
    pool.add_argument("--min-day-percent", type=int, help="Count people meeting this percent of full days (1 to 100)")
    args = parser.parse_args()
    try:
        if args.mode == "summarize":
            report = read_archive(args.archive, "UTC" if args.utc else None)
            result = participant(report, args.first, args.last, args.min_starts, args.max_starts,
                                 utc=args.utc, response_only=args.response_only)
        else:
            result = combine(read_reports(args.files), args.min_days, min_day_percent=args.min_day_percent)
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error, OverflowError, RecursionError):
        parser.error("Check the archive, unique input files, study settings, build, policy and counts.")
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
