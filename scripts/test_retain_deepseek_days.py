import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

if __package__:
    from .retain_deepseek_days import HOUR, read_archive, snapshot
else:
    from retain_deepseek_days import HOUR, read_archive, snapshot


class Retention(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / "diagnostics.db"
        self.archive = Path(tmp.name) / "archive.db"
        self.db = sqlite3.connect(self.source)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE diagnostic_events(id, request_id, at, type, source, outcome, data);
            CREATE TABLE diagnostic_meta(key, value);
            INSERT INTO diagnostic_meta VALUES('stream_id','local-stream');
            CREATE TABLE diagnostic_metric_meta(key, value);
            CREATE TABLE diagnostic_metric_hours(hour, series, data);
        """)
        self.request(1)
        self.capture()

    def event(self, hour, kind, source=None, model="deepseek-v4.1-flash", trace=None):
        data = dict(kind="user", actor="client", caller="codex", endpoint="chat", model=model)
        self.db.execute("INSERT INTO diagnostic_events VALUES(?,?,?,?,?,?,?)",
                        (f"event-{hour}-{kind}", f"private-{trace or hour}", hour * HOUR, kind,
                         source, "passed", json.dumps(data)))
        self.db.execute("INSERT INTO diagnostic_metric_hours VALUES(?,?,?)",
                        (hour * HOUR, json.dumps(dict(type=kind, kind="user")), '{"count":1}'))

    def request(self, hour, source="other", model="deepseek-v4.1-flash"):
        self.event(hour, "request.start")
        self.event(hour, "attempt.start", source)
        self.event(hour, "attempt.finish", source)
        self.event(hour, "request.finish", source, model)

    def capture(self):
        self.db.commit()
        return snapshot(self.source, self.archive, "UTC")

    def label(self, build, policy):
        for table, field in (("diagnostic_events", "data"), ("diagnostic_metric_hours", "series")):
            self.db.execute(f"""UPDATE {table} SET {field}=json_set({field},'$.runtimeBuild',?,'$.routingPolicy',?)
                             WHERE json_type({field},'$.runtimeBuild') IS NULL""", (build, policy))
        self.db.commit()

    def test_archive_binding_and_matching_hourly_controls(self):
        fresh = self.archive.with_name("selected.db")
        pair = ("a" * 64, "baseline")
        self.label(*pair)
        with self.assertRaisesRegex(ValueError, "archive"):
            snapshot(self.source, self.archive, "UTC", *pair)
        self.assertEqual(snapshot(self.source, fresh, "UTC")["cohort"]["routing_policy"], "baseline")
        self.request(25)
        self.request(49)
        self.label(*pair)
        # Reused IDs and identical hours across cohorts must stay separate.
        for other in (("a" * 64, "supply-v1"), ("b" * 64, "baseline")):
            self.request(25, source="orcarouter", model="other")
            self.request(80)
            self.label(*other)
            with self.assertRaisesRegex(ValueError, "archive"):
                snapshot(self.source, fresh, "UTC", *other)
        with self.assertRaisesRegex(ValueError, "Mixed"):
            snapshot(self.source, fresh, "UTC")
        unused = self.archive.with_name("unused.db")
        with self.assertRaisesRegex(ValueError, "Mixed"):
            snapshot(self.source, unused, "UTC")
        self.assertFalse(unused.exists())
        result = snapshot(self.source, fresh, "UTC", *pair)
        self.assertEqual(result["days"]["count"], 1)
        self.assertEqual(result["days_without_observed_orcarouter"]["total"], 1)
        self.assertEqual(len(result["daily"]), 3)
        self.assertEqual(result["daily"][1]["requests"], 1)
        self.db.execute("""UPDATE diagnostic_metric_hours SET data='{"count":2}' WHERE hour=?
                         AND json_extract(series,'$.runtimeBuild')=? AND json_extract(series,'$.routingPolicy')=?""",
                        (25 * HOUR, *pair))
        self.db.commit()
        self.assertEqual(snapshot(self.source, fresh, "UTC", *pair)["days"]["total"], 0)

    def test_old_archive_never_silently_adopted(self):
        with sqlite3.connect(self.archive) as state:
            state.execute("DROP TABLE cohort")
        with self.assertRaisesRegex(ValueError, "unscoped"):
            self.capture()

    def test_global_overflow_cannot_be_attributed(self):
        self.request(25)
        self.request(49)
        self.db.execute("INSERT INTO diagnostic_metric_hours VALUES(?,?,?)",
                        (25 * HOUR, '{"type":"overflow"}', '{"count":1}'))
        self.assertIn("overflow", self.capture()["daily"][1]["excluded"])

    def test_overlap_rotation_and_failed_orca_attempt_before_retry(self):
        self.request(25)
        self.capture()
        self.capture()
        self.db.execute("DELETE FROM diagnostic_events")
        self.event(49, "request.start")
        self.event(49, "attempt.start", "orcarouter")
        self.event(50, "attempt.start", "other", trace=49)
        self.event(50, "attempt.finish", "other", trace=49)
        self.event(50, "request.finish", "other", trace=49)
        self.request(75, model="other")
        self.request(98)
        result = self.capture()
        self.assertEqual(result["days"]["count"], 2)
        self.assertEqual(result["days"]["total"], 3)
        self.assertEqual(result["days_without_observed_orcarouter"]["total"], 2)
        self.assertEqual(result["days_without_observed_orcarouter"]["count"], 1)
        self.assertEqual(result["daily"][1]["requests"], 1)
        for label in (b"private-", b"local-stream", b"event-", b"deepseek-v4.1-flash"):
            self.assertNotIn(label, self.archive.read_bytes())

    def test_missing_trace_despite_overlap_and_recorded_drops(self):
        self.request(25)
        self.request(26)
        self.db.execute("DELETE FROM diagnostic_events WHERE at=?", (25 * HOUR,))
        self.request(50)
        result = self.capture()
        self.assertIn("request.start", result["daily"][1]["excluded"])
        self.assertEqual(result["days"]["total"], 0)
        self.db.execute("INSERT INTO diagnostic_metric_meta VALUES('dropped_events',1)")
        self.request(73)
        result = self.capture()
        self.assertIn("diagnostic_drops", result["daily"][2]["excluded"])
        self.assertEqual(result["days"]["total"], 0)

    def test_midnight_finish_after_start_evicted(self):
        self.event(47, "request.start")
        self.event(47, "attempt.start", "other")
        self.capture()
        self.db.execute("DELETE FROM diagnostic_events")
        self.event(48, "attempt.finish", "other", trace=47)
        self.event(48, "request.finish", "other", trace=47)
        self.assertEqual(self.capture()["days"]["count"], 1)

    def test_unknown_route_and_mismatched_state(self):
        self.event(25, "request.start")
        self.event(25, "request.finish", "other")
        self.request(49)
        result = self.capture()
        self.assertEqual(result["days"]["count"], 1)
        self.assertEqual(result["days_without_observed_orcarouter"]["total"], 0)
        with self.assertRaises(ValueError):
            snapshot(self.source, self.archive, "America/New_York")
        self.db.execute("UPDATE diagnostic_meta SET value='another'")
        with self.assertRaises(ValueError):
            self.capture()

    def test_existing_archive_is_read_only_even_when_regrouped(self):
        self.request(20)
        self.capture()
        self.request(26)
        self.request(47)
        self.request(49)
        self.request(55)
        initial = self.capture()
        before = self.archive.read_bytes()
        self.assertEqual(read_archive(self.archive), initial)
        local = read_archive(self.archive, "America/New_York")
        self.assertEqual(local["timezone"], "America/New_York")
        self.assertEqual(local["cohort"], initial["cohort"])
        self.assertEqual(initial["days"]["total"], 1)
        self.assertEqual(local["days"]["total"], 2)
        self.assertEqual([d["requests"] for d in local["daily"]], [1, 2, 2, 1])
        self.assertEqual(self.archive.read_bytes(), before)
        self.assertEqual(read_archive(self.archive), initial)

    def test_read_only_report_cannot_create_or_extend_state(self):
        missing = self.archive.with_name("missing.db")
        with self.assertRaises(sqlite3.Error):
            read_archive(missing)
        self.assertFalse(missing.exists())
        with self.assertRaises(sqlite3.Error):
            read_archive(self.source)
        self.request(23)
        self.capture()
        self.request(27)
        self.request(48)
        self.db.commit()
        self.assertEqual(read_archive(self.archive)["days"]["total"], 0)
        self.assertEqual(self.capture()["days"]["total"], 1)

    def test_read_only_report_keeps_drops_after_timezone_change(self):
        self.request(16)
        self.capture()
        self.request(35)
        self.db.execute("INSERT INTO diagnostic_metric_meta VALUES('dropped_events',1)")
        self.request(57)
        self.capture()
        alternate = read_archive(self.archive, "America/New_York")
        self.assertEqual(alternate["days"]["total"], 0)
        self.assertIn("diagnostic_drops", alternate["daily"][1]["excluded"])

    def evidence(self, hour, value):
        self.db.execute("""UPDATE diagnostic_events SET data=json_set(data,'$.modelEvidence',?)
                         WHERE id=?""", (value, f"event-{hour}-attempt.finish"))

    def test_explicit_response_needs_same_successful_route_and_label(self):
        for h, evidence in enumerate(("response", "adapter", "mixed", "dispatch", None,
                                      "response", "response", "response", "other"), 25):
            self.request(h, source="private-route")
            self.evidence(h, evidence)
        self.db.execute("UPDATE diagnostic_events SET source='different' WHERE id='event-30-attempt.finish'")
        self.db.execute("""UPDATE diagnostic_events SET data=json_set(data,'$.model','deepseek-v4.1-flash-1214')
                           WHERE id='event-31-attempt.finish'""")
        self.db.execute("UPDATE diagnostic_events SET outcome='failed' WHERE id='event-32-attempt.finish'")
        self.request(49)
        result = self.capture()
        self.assertEqual(result["daily"][1]["outcomes"], {"target": 9})
        self.assertEqual(result["daily"][1]["target_named_in_response"], 1)
        self.assertEqual(result["days_named_in_response"]["count"], 0)
        self.assertEqual(self.capture(), result)
        self.assertEqual(read_archive(self.archive), result)
        for word in (b"private-route", b"deepseek-v4", b"private-"):
            self.assertNotIn(word, self.archive.read_bytes())

    def test_evidence_join_can_complete_later_but_never_borrows_a_second_win(self):
        for h in (25, 28, 31):
            self.event(h, "request.start")
            self.event(h, "attempt.start", "first")
            self.event(h, "attempt.finish", "first")
            self.evidence(h, "response")
        self.capture()
        self.db.execute("DELETE FROM diagnostic_events WHERE id='event-28-attempt.finish'")
        for h in (25, 28, 31):
            self.event(h + 2, "request.finish", "first", trace=h)
        self.event(32, "attempt.finish", "second", trace=31)
        self.evidence(32, "response")
        self.request(50)
        result = self.capture()
        self.assertEqual(result["daily"][1]["outcomes"], {"target": 3})
        self.assertEqual(result["daily"][1]["target_named_in_response"], 1)

    def test_passing_response_cannot_follow_its_request_finish(self):
        self.event(25, "request.start")
        self.event(26, "request.finish", "mine", trace=25)
        self.event(27, "attempt.finish", "mine", trace=25)
        self.evidence(27, "response")
        self.request(50)
        day = self.capture()["daily"][1]
        self.assertTrue(day["covered"])
        self.assertEqual(day["target_named_in_response"], 0)

    def test_legacy_or_failed_attempts_cannot_supply_a_label(self):
        self.request(29)
        self.evidence(29, "response")
        self.request(50)
        named = self.capture()
        self.assertEqual(named["days_named_in_response"]["count"], 1)
        with sqlite3.connect(self.archive) as state:
            state.execute("UPDATE events SET result=NULL WHERE type='attempt.finish'")
        before = self.archive.read_bytes()
        historical = read_archive(self.archive)
        self.assertEqual(historical["days_named_in_response"]["count"], 0)
        self.assertEqual(historical["days"], named["days"])
        self.assertEqual(before, self.archive.read_bytes())

    def test_a_failed_attempt_and_a_different_success_do_not_share_evidence(self):
        for h in (25, 30, 35):
            self.event(h, "request.start")
            self.event(h + 1, "attempt.finish", "first", trace=h)
            self.evidence(h + 1, "response")
            self.event(h + 2, "attempt.finish", "second", trace=h)
            self.evidence(h + 2, "adapter" if h == 25 else "response")
            self.event(h + 3, "request.finish", "second", trace=h)
            self.db.execute("UPDATE diagnostic_events SET outcome='failed' WHERE id=?",
                            (f"event-{h+1}-attempt.finish",))
        self.db.execute("""UPDATE diagnostic_events SET data=json_set(data,'$.httpStatus',429)
                           WHERE id='event-32-attempt.finish'""")
        self.request(50)
        day = self.capture()["daily"][1]
        self.assertEqual(day["target_named_in_response"], 1)
        self.assertTrue(day["covered"])

    def test_missing_attempt_outcome_cannot_confirm_a_sole_winner(self):
        self.event(25, "request.start")
        self.event(26, "attempt.finish", "other", trace=25)
        self.db.execute("UPDATE diagnostic_events SET outcome=NULL WHERE id='event-26-attempt.finish'")
        self.event(27, "attempt.finish", "actual", trace=25)
        self.evidence(27, "response")
        self.event(28, "request.finish", "actual", trace=25)
        self.request(49)
        self.assertEqual(self.capture()["days_named_in_response"]["count"], 0)
