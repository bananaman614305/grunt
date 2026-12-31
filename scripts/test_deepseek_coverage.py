import json
import runpy
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


coverage = runpy.run_path(str(Path(__file__).with_name("deepseek_coverage.py")))
report = coverage["report"]
MODEL = "deepseek/deepseek-v4.1-flash:free"
DAY = 86_400_000


class CoverageTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "diagnostics.db"
        self.db = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE diagnostic_events(request_id, at, type, outcome, source, data)")

    def add(self, key, day, event, outcome=None, source="source", **fields):
        data = {"kind": "user", "model": MODEL, **fields}
        self.db.execute("INSERT INTO diagnostic_events VALUES(?,?,?,?,?,?)",
                        (key, day * DAY, event, outcome, source, json.dumps(data)))

    def start(self, key, day, **fields):
        self.add(key, day, "request.start", **{
            "actor": "client", "caller": "pi", "endpoint": "chat", **fields})

    def request(self, key, day, outcome="passed", **fields):
        self.start(key, day)
        self.add(key, day, "request.finish", outcome, **fields)

    def test_completion_label_evidence_requires_a_single_matching_winner(self):
        for i, evidence in enumerate(("response", "adapter", "dispatch", "mixed", "private-unknown", None)):
            key = "turn-" + str(i)
            self.request(key, 1)
            self.add(key, 1, "attempt.finish", "passed", modelEvidence=evidence)
        for key in ("missing", "other-source", "other-model", "duplicate", "mismatch", "failed", "after"):
            self.request(key, 2)
        for key in ("duplicate", "duplicate", "mismatch"):
            self.add(key, 2, "attempt.finish", "passed", modelEvidence="response")
        for key in ("other-source", "mismatch"):
            self.add(key, 2, "attempt.finish", "passed", source="other", modelEvidence="response")
        self.add("other-model", 2, "attempt.finish", "passed", model="other", modelEvidence="response")
        self.add("failed", 2, "attempt.finish", "failed", modelEvidence="response")
        self.add("after", 3, "attempt.finish", "passed", modelEvidence="response")
        self.request("other-family", 2, model="other")
        self.add("other-family", 2, "attempt.finish", "passed", model="other", modelEvidence="response")
        self.request("miss", 2, "failed")
        self.add("miss", 2, "attempt.finish", "passed", modelEvidence="response")
        result = report(self.path)
        self.assertEqual(result["observed_requests"]["count"], 13)
        self.assertEqual(result["target_model_evidence"],
                         dict(response=1, adapter=1, dispatch=1, mixed=1, unknown=2, unmatched=7))
        self.assertEqual(result["target_named_in_response"],
                         dict(count=1, total=15, unresolved=9, lower=1 / 15, upper=10 / 15))
        self.assertNotIn("private-unknown", json.dumps(result))
        self.assertNotIn("turn-", json.dumps(result))

    def test_response_labels_split_interior_days_without_reclassifying_prior_history(self):
        for day in range(1, 6):
            key = str(day)
            self.request(key, day)
            if day != 3:
                self.add(key, day, "attempt.finish", "passed", modelEvidence="response")
        self.add("2", 2, "attempt.finish", "failed", modelEvidence="dispatch")
        self.add("orphan-4", 4, "request.finish", "passed", source="other")
        result = report(self.path)
        self.assertEqual([d["covered"] for d in result["daily"]], [None, True, True, False, None])
        self.assertEqual(result["target_named_in_response"]["count"], 4)
        self.assertEqual(result["days_named_in_response"],
                         dict(count=1, total=3, unresolved=1, lower=1 / 3, upper=2 / 3))
        self.assertEqual([d["target_named_in_response"] for d in result["daily"]], [1, 1, 0, 1, 1])

    def test_legacy_and_missing_evidence_are_unresolved_and_cannot_repair_known_failures(self):
        for day in range(1, 5):
            self.request(str(day), day)
        self.request("adapter", 2)
        self.add("adapter", 2, "attempt.finish", "passed", modelEvidence="adapter")
        self.add("3", 3, "attempt.finish", "passed")
        result = report(self.path)
        self.assertEqual(result["target_named_in_response"],
                         dict(count=0, total=5, unresolved=4, lower=0, upper=4 / 5))
        self.assertEqual(result["days_named_in_response"],
                         dict(count=0, total=2, unresolved=1, lower=0, upper=0.5))

    def test_validated_listing_and_exact_pair(self):
        for build, policy in (("a" * 64, "baseline"), ("a" * 64, "preferred-model-v1"),
                              ("b" * 64, "baseline"), ("private-build", "private-policy")):
            labels = dict(runtimeBuild=build, routingPolicy=policy)
            self.start("private-trace", 1, **labels)
            self.add("private-trace", 2, "request.finish", "passed", **labels)
        self.start("legacy", 3)
        for arguments in ({}, dict(runtime_build="a" * 64), dict(routing_policy="baseline"),
                          dict(runtime_build="a" * 8, routing_policy="baseline"),
                          dict(runtime_build="c" * 64, routing_policy="baseline")):
            with self.assertRaises(ValueError):
                report(self.path, **arguments)
        result = report(self.path, "UTC", "a" * 64, "baseline")
        self.assertEqual(result["observed_requests"], {"count": 1, "total": 1, "fraction": 1})
        self.assertEqual(result["cohort"]["runtime_build"], "a" * 64)
        for name in ("deepseek_coverage", "retain_deepseek_days"):
            listing = subprocess.check_output([sys.executable, str(Path(__file__).with_name(name + ".py")),
                                               str(self.path), "--list-cohorts"], text=True)
            self.assertNotIn("private-", listing)
            counts = json.loads(listing)["cohorts"]
            self.assertEqual(len(counts), 5)
            self.assertEqual(sum(c["events"]["request.start"] for c in counts), 5)

    def test_resume_policy_has_its_own_cohort(self):
        for policy in ("preferred-coverage-v1", "preferred-resume-v1"):
            labels = dict(runtimeBuild="a" * 64, routingPolicy=policy)
            self.start(policy, 1, **labels)
            self.add(policy, 2, "request.finish", "passed", **labels)
        result = report(self.path, "UTC", "a" * 64, "preferred-resume-v1")
        self.assertEqual(result["observed_requests"]["total"], 1)
        self.assertEqual(result["cohort"]["routing_policy"], "preferred-resume-v1")

    def test_partial_or_null_labels_are_never_legacy(self):
        for labels in (dict(runtimeBuild="a" * 64), dict(routingPolicy="baseline"),
                       dict(runtimeBuild=None, routingPolicy=None), dict(runtimeBuild="a" * 64, routingPolicy="x")):
            self.db.execute("DELETE FROM diagnostic_events")
            self.start("private", 1, **labels)
            with self.assertRaisesRegex(ValueError, "Invalid"):
                report(self.path)

    def test_hourly_only_second_build_requires_selection(self):
        self.start("same", 1, runtimeBuild="a" * 64, routingPolicy="baseline")
        self.assertEqual(report(self.path)["cohort"]["label"], "labelled")
        self.db.execute("CREATE TABLE diagnostic_metric_hours(series, data)")
        series = dict(kind="user", type="request.finish", runtimeBuild="b" * 64, routingPolicy="baseline")
        self.db.execute("INSERT INTO diagnostic_metric_hours VALUES(?,?)", (json.dumps(series), '{"count":5}'))
        with self.assertRaisesRegex(ValueError, "Mixed"):
            report(self.path)
        self.assertEqual(report(self.path, "UTC", "a" * 64, "baseline")["outcomes"], {"missing_finish": 1})

    def test_preferred_model_key(self):
        for model in ("deepseek/deepseek-v4.1-flash-1214-free", "deepseek-v4.1-flash-1214:free",
                      "DeepSeek-V4.1-Flash-1017-Free", "new-gateway/deepseek-v4.1-flash-2026-12-11-eco",
                      "DeepSeek V4.1 Flash", "deepseek/deepseek-v4.1-flash-1214"):
            self.assertTrue(coverage["target"](model), model)
        for model in ("deepseek-flash", "deepseek/deepseek-flash-free", "deepseek-v4-flash",
                      "deepseek-v4.1-flash-9999", "deepseek-v4.2-flash", "deepseek-v4.1-flash-turbo"):
            self.assertFalse(coverage["target"](model), model)

    def test_daily_volume_combines_models_without_imputing_missing_tokens(self):
        self.request("left", 0)
        self.request("right", 2)
        self.request("target", 1)
        self.request("fallback", 1, model="other")
        self.add("target", 1, "attempt.finish", "passed", inputTokens=750000, outputTokens=0)
        self.add("fallback", 1, "attempt.finish", "passed", model="other", outputTokens=350000)
        result = report(self.path)
        self.assertEqual(result["daily"][1]["reported_completion_usage"],
                         dict(input_tokens=750000, output_tokens=350000, unknown_input=1, unknown_output=0))
        self.assertEqual(result["daily_token_histogram"], {"interior": {"1": 1}, "boundary": {"unreported": 2}})

    def test_exact_model_on_finish_only(self):
        self.request("requested-target", 0, model="deepseek-v4.1-flash-pro")
        self.request("missing-model", 0, model=None)
        self.request("missing-source", 0, source=None)
        self.start("routed", 0, model="grunt")
        self.add("routed", 0, "request.finish", "passed", model="DeepSeek-AI/DeepSeek-V4.1-Flash")
        self.add("requested-target", 0, "attempt.finish", "passed")
        result = report(self.path)
        self.assertEqual(result["observed_requests"], dict(count=1, total=4, fraction=0.25))
        self.assertEqual(result["outcomes"], dict(target=1, unattributed=2, other=1))
        self.assertNotIn("requested-target", json.dumps(result))

    def test_boundaries_failures_and_inactive_days(self):
        for day in (0, 1, 3, 5):
            self.request(str(day), day)
        self.request("failure", 3, "failed", errorCode="quota")
        self.request("cancel", 3, "cancelled")
        self.request("empty", 3, usableOutputObserved=False)
        self.request("truncated", 3, failureReason="length")
        self.request("error", 3, httpStatus=500)
        self.start("pending", 3)
        result = report(self.path)
        self.assertEqual(result["observed_active_days"], dict(count=1, total=2, fraction=0.5))
        self.assertEqual([d["covered"] for d in result["daily"]], [None, True, False, None])
        self.assertEqual(result["outcomes"], dict(target=4, quota_failure=1, cancelled=1,
                                                  incomplete=2, failed=1, missing_finish=1))
        self.assertIsNone(result["sessions"])

    def test_retention_and_duplicate_records(self):
        for day in range(4):
            self.request(str(day), day)
        self.add("orphan", 1, "request.finish", "passed")
        self.add("2", 2, "request.finish", "passed")
        result = report(self.path)
        self.assertEqual(result["observed_active_days"]["fraction"], 0)
        self.assertEqual(result["unmatched_user_finishes"], 1)
        self.assertEqual(result["outcomes"], dict(ambiguous=1, target=3))

    def test_exclude_non_client_and_unknown_callers(self):
        for key, fields in enumerate([{"actor": "worker"}, {"caller": "eval-postpub"},
                                      {"caller": None}, {"endpoint": None}, {"kind": "maintenance"}]):
            self.start(key, 0, **fields)
        result = report(self.path)
        self.assertIsNone(result["observed_requests"]["fraction"])
        self.assertIsNone(result["observed_active_days"]["fraction"])
        self.assertEqual(result["daily"], [])
        for field in ("target_named_in_response", "days_named_in_response"):
            self.assertEqual(result[field], dict(count=0, total=0, unresolved=0, lower=None, upper=None))

    def test_usage_requires_one_matching_passed_attempt(self):
        for key in ("winner", "duplicate", "absent"):
            self.request(key, 0)
        self.add("winner", 0, "attempt.finish", "failed", inputTokens=100)
        self.add("winner", 0, "attempt.finish", "passed", source="other", inputTokens=100)
        self.add("winner", 0, "attempt.finish", "passed", inputTokens=0, outputTokens=8)
        for _ in range(2):
            self.add("duplicate", 0, "attempt.finish", "passed", inputTokens=50)
        self.assertEqual(report(self.path)["reported_completion_usage"]["target"],
                         dict(input_tokens=0, output_tokens=8, unknown_input=2, unknown_output=2))

    def test_start_date_and_read_only(self):
        self.start("across-midnight", 1, turnId="turn")
        self.add("across-midnight", 2, "request.finish", "passed")
        self.assertEqual(report(self.path, "America/New_York")["daily"][0]["date"], "1970-01-01")
        self.assertEqual(report(self.path)["daily"][0]["date"], "1970-01-02")
        missing = self.path.with_name("missing.db")
        with self.assertRaises(sqlite3.OperationalError):
            report(missing)
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
