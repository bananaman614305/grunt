import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

if __package__:
    from .deepseek_user_days import combine, participant, read_reports
else:
    from deepseek_user_days import combine, participant, read_reports


def summary(*days, low=1, high=None):
    report = {
        "cohort": {"label": "labelled", "runtime_build": "c" * 64, "routing_policy": "baseline"},
        "timezone": "America/New_York",
        "scope": "private",
        "daily": [
            {"date": f"2026-03-{i:02}", "requests": n, "outcomes": {"target": ok, "other": n - ok},
             "excluded": [] if status is not None else ["gap"], "covered": status, "orcarouter_observed": orca}
            for i, (n, ok, status, orca) in enumerate(days, 1)
        ],
    }
    return participant(report, "2026-03-02", "2026-03-07", low, high)


PASS = (3, 3, True, False)
FAIL = (10, 9, False, True)
GAP = (25, 25, None, None)


class UserDays(unittest.TestCase):
    def test_equal_voice_despite_unequal_activity(self):
        a = summary(GAP, PASS)
        b = summary(GAP, FAIL, FAIL, FAIL)
        result = combine([a, b])
        self.assertEqual(result["mean_user_day_fraction"], .5)
        self.assertEqual(result["days"]["fraction"], .25)
        self.assertAlmostEqual(result["requests"]["fraction"], 30 / 33)
        self.assertEqual(result["users_covering_all_eligible_days"]["count"], 1)
        self.assertEqual(result["users_covering_any_eligible_day"]["total"], 2)

    def test_date_range_volume_and_gaps_are_separate(self):
        row = summary(PASS, GAP, PASS, FAIL, (2, 1, False, False), (11, 0, False, True),
                      (4, 3, False, None), FAIL, low=3, high=10)
        self.assertEqual(row["days"], 3)
        self.assertEqual(row["covered"], 1)
        self.assertEqual(row["excluded"], 1)
        self.assertEqual(row["outside_volume"], 2)
        self.assertEqual(row["unknown_orca"], 1)
        result = combine([row])
        self.assertEqual(result["days_without_observed_orcarouter"], {"count": 1, "total": 1, "fraction": 1})
        self.assertEqual(result["mean_user_day_fraction"], 1 / 3)
        self.assertNotIn("2026-03-04", json.dumps(row))
        self.assertNotIn("New_York", json.dumps(row))
        self.assertNotIn("private", json.dumps(row))

    def test_ineligible_users_are_disclosed_and_never_graded_as_failures(self):
        no_data = summary(GAP, GAP)
        result = combine([no_data])
        self.assertIsNone(result["mean_user_day_fraction"])
        self.assertIsNone(result["days"]["fraction"])
        self.assertEqual(result["excluded_users"], 1)
        result = combine([no_data, summary(GAP, PASS, PASS), summary(GAP, FAIL)], min_days=2)
        self.assertEqual(result["mean_user_day_fraction"], 1)
        self.assertEqual(result["excluded_users"], 2)
        self.assertEqual(result["days"]["total"], 2)
        self.assertEqual(result["days_below_minimum"], 1)

    def test_reject_incomparable_or_corrupted_inputs(self):
        a = summary(PASS, PASS, FAIL)
        for changes in ({"covered": 3}, {"covered": True}, {"days": -1}, {"unknown_orca": 2},
                        {"target": 13}, {"target": 0}, {"target": -1}, {"without_orca_covered": 2},
                        {"unknown": "private"}, {"requests": 1}, {"days": 7}, {"schema": False}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                combine([a, dict(a, **changes)])
        for changes in ({"build": "e" * 64}, {"policy": "preferred-resume-v1"}, {"high": 12},
                        {"first": "2026-03-01"}, {"last": "2026-03-08"}, {"clock": "UTC"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                combine([a, dict(a, **changes)])
        for values in ((0, 1), (2, 1)):
            with self.assertRaises(ValueError):
                summary(PASS, low=values[0], high=values[1])
        with self.assertRaises(ValueError):
            combine([a], min_days=0)
        with self.assertRaises(ValueError):
            combine([])

    def test_reject_unscoped_or_inconsistent_single_reports(self):
        a = summary(PASS, PASS, FAIL)
        for changes in ({"build": ""}, {"policy": "unknown"}, {"clock": "local-secret"},
                        {"schema": True}, {"last": "2025-03-02"}, {"without_orca": 0}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                combine([dict(a, **changes)])
        with self.assertRaises(ValueError):
            summary(GAP, (3, 3, False, True))

    def test_repeated_paths_rejected_but_independent_equal_results_retained(self):
        with tempfile.TemporaryDirectory() as tmp:
            a, b = [Path(tmp) / s for s in ["a.json", "b.json"]]
            for f in (a, b):
                f.write_text(json.dumps(summary(GAP, PASS)))
            self.assertEqual(combine(read_reports([a, b]))["users"], 2)
            with self.assertRaises(ValueError):
                read_reports([a, a])
            b.unlink()
            b.hardlink_to(a)
            with self.assertRaises(ValueError):
                read_reports([a, b])

    def test_cli_uses_only_complete_dates_and_never_opens_for_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "raw.sqlite"
            with sqlite3.connect(archive) as db:
                db.executescript("""
                    CREATE TABLE cohort(build, policy);
                    CREATE TABLE baseline(timezone, first, latest, drops);
                    INSERT INTO baseline VALUES ('UTC', 0, 259200000, 0);
                    CREATE TABLE gaps(first, last, reason);
                    INSERT INTO gaps VALUES (172800000, 172800001, 'missing_history');
                    CREATE TABLE events(trace, at, type, coding, result, orca);
                """)
                db.execute("INSERT INTO cohort VALUES (?, 'baseline')", ("a" * 64,))
                for day in range(4):
                    db.executemany("INSERT INTO events VALUES (?,?,?,?,?,?)", [
                        (f"private-{day}", day * 86400000, "request.start", 1, None, None),
                        (f"private-{day}", day * 86400000 + 1, "attempt.start", 0, None, 0),
                        (f"private-{day}", day * 86400000 + 2, "request.finish", 0, "target", 0),
                    ])
            db.close()
            before = archive.read_bytes()
            command = [sys.executable, "-B", str(Path(__file__).with_name("deepseek_user_days.py"))]
            summary_text = subprocess.check_output(
                command + ["summarize", str(archive), "--first", "1970-01-01", "--last", "1970-01-04", "--utc"],
                text=True)
            self.assertNotIn("private", summary_text)
            self.assertNotIn("1970-01-02", summary_text)
            self.assertEqual(archive.read_bytes(), before)
            report = Path(tmp) / "summary.json"
            report.write_text(summary_text)
            result = json.loads(subprocess.check_output(command + ["combine", str(report)]))
            self.assertEqual(result["mean_user_day_fraction"], 1)
            self.assertEqual(result["excluded_observed_days"], 3)
            self.assertEqual(result["days_without_observed_orcarouter"]["total"], 1)
            strict = subprocess.check_output(
                command + ["summarize", str(archive), "--first", "1970-01-01", "--last", "1970-01-04",
                           "--utc", "--response-only"], text=True)
            self.assertNotIn("private", strict)
            report.write_text(strict)
            result = json.loads(subprocess.check_output(
                command + ["combine", str(report), "--min-day-percent", "80"]))
            self.assertEqual(result["study"]["attribution"], "response")
            self.assertEqual(result["requests"]["count"], 0)
            self.assertEqual(result["unconfirmed_target_requests"], 1)
            self.assertEqual(result["users_meeting_day_target"]["count"], 0)
            self.assertEqual(before, archive.read_bytes())
            failed = subprocess.run(command + ["combine", str(archive)], capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertNotIn("private", failed.stderr)
            self.assertNotIn(str(archive), failed.stderr)

    def test_response_only_keeps_unconfirmed_requests_in_denominator(self):
        data = {"cohort": {"label": "labelled", "runtime_build": "a" * 64, "routing_policy": "baseline"},
                "daily": [{"date": f"2026-03-0{i}", "requests": 5, "covered": True, "excluded": [],
                           "outcomes": {"target": 5}, "target_named_in_response": n, "orcarouter_observed": False}
                          for i, n in enumerate((4, 5), 1)]}
        def run(strict):
            return participant(data, "2026-03-01", "2026-03-02", response_only=strict)
        plain, strict = run(False), run(True)
        self.assertEqual((plain["target"], plain["covered"]), (10, 2))
        self.assertEqual((strict["target"], strict["covered"], strict["requests"]), (9, 1, 10))
        self.assertEqual(strict["without_orca_covered"], 1)
        self.assertEqual(combine([strict])["unconfirmed_target_requests"], 1)
        for mixed in ([strict, plain], [plain, strict]):
            with self.assertRaises(ValueError):
                combine(mixed)
        for invalid in (-1, 6, True, 2.5):
            data["daily"][0]["target_named_in_response"] = invalid
            with self.assertRaises(ValueError):
                run(True)
        for invalid in (-1, 2, True, 0.5):
            with self.assertRaises(ValueError):
                combine([dict(strict, unconfirmed=invalid)])

    def test_day_goal_counts_people_without_rounding_or_volume_weighting(self):
        a = summary(GAP, FAIL, PASS, PASS, PASS, PASS)
        b = summary(GAP, FAIL, FAIL, PASS, PASS, PASS)
        c = summary(GAP, PASS)
        for percent, count in [(60, 2), (61, 1), (80, 1), (81, 0), (100, 0)]:
            v = combine([a, b, c], min_days=2, min_day_percent=percent)
            self.assertEqual(v["users_meeting_day_target"], {"count": count, "total": 2, "fraction": count / 2})
            self.assertEqual(v["min_day_percent"], percent)
        for invalid in (0, 101, -5, True, 77.3):
            with self.assertRaises(ValueError):
                combine([a], min_day_percent=invalid)
