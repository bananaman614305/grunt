"""Offline tests: no live paths, provider calls or service mutation."""
import concurrent.futures
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unittest
import uuid

spec = importlib.util.spec_from_file_location('collector', Path(__file__).with_name('passive-efficiency-collector.py'))
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
NOW = 1795360000000


class PassiveCollectorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'source.db'
        self.state = self.root / 'state'
        self.package = self.root / 'package.json'
        self.package.write_text(json.dumps({'version': '0.9.6'}))
        self.stream = str(uuid.uuid4())
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.executescript('CREATE TABLE diagnostic_meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE diagnostic_events(seq INTEGER PRIMARY KEY,id TEXT,at INTEGER,data TEXT);')
            con.execute('INSERT INTO diagnostic_meta VALUES(?,?)', ('stream_id', self.stream))
        self.source.chmod(0o600)

    def add(self, seq, at=None, event_id=None, **extra):
        at = NOW - 1000 if at is None else at
        event_id = event_id or str(uuid.uuid4())
        value = {'version': 1, 'id': event_id, 'at': at, 'requestId': str(uuid.uuid4()), 'kind': 'user',
                 'actor': 'client', 'source': 'runcrate', 'type': 'request.finish', 'outcome': 'passed', 'durationMs': 120, **extra}
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.execute('INSERT INTO diagnostic_events VALUES(?,?,?,?)', (seq, event_id, at, json.dumps(value)))
        return event_id

    def run_tick(self, **kwargs):
        return collector.collect(self.source, self.state, self.package, now=kwargs.pop('now', NOW), **kwargs)

    def result(self):
        return collector.report(self.state)

    def total(self):
        return sum(row['events'] for row in self.result()['hourly'])

    def test_source_read_only_and_private_output(self):
        self.add(1)
        before = hashlib.sha256(self.source.read_bytes()).hexdigest()
        self.assertEqual(self.run_tick()['processedEvents'], 1)
        self.assertEqual(hashlib.sha256(self.source.read_bytes()).hexdigest(), before)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.state / 'efficiency.sqlite').stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.result()['hourly'][0]['runtimeVersion'], 'unknown')

    def test_batch_restart_and_pruned_raw_keep_aggregates(self):
        for i in range(1, 6):
            self.add(i)
        self.assertTrue(self.run_tick(max_events=2)['backlogRemaining'])
        self.assertEqual(self.total(), 2)
        self.run_tick(max_events=2)
        self.run_tick(max_events=2)
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.execute('DELETE FROM diagnostic_events')
        self.assertEqual(self.run_tick()['processedEvents'], 0)
        self.assertEqual(self.total(), 5)
        self.assertEqual(self.run_tick()['processedEvents'], 0)

    def test_duplicate_id_and_repeat_ticks_count_once(self):
        event_id = self.add(1)
        self.add(2, event_id=event_id)
        self.assertEqual(self.run_tick()['duplicateEvents'], 1)
        self.assertEqual(self.run_tick()['processedEvents'], 0)
        self.assertEqual(self.total(), 1)

    def test_retention_gap_is_explicit_and_not_a_zero_baseline(self):
        self.add(80)
        self.run_tick()
        self.assertEqual(self.result()['coverageGaps'][0]['reason'], 'startup_history_unavailable')
        self.add(100)
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.execute('DELETE FROM diagnostic_events WHERE seq=80')
        self.run_tick(now=NOW + 100)
        gaps = self.result()['coverageGaps']
        self.assertEqual(gaps[-1]['reason'], 'unobserved_sequence_range')
        self.assertEqual((gaps[-1]['fromSeq'], gaps[-1]['toSeq']), (81, 99))
        self.assertEqual(self.total(), 2)

    def test_stream_change_resets_cursor_and_records_boundary(self):
        self.add(50)
        self.run_tick()
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.execute('DELETE FROM diagnostic_events')
            con.execute('UPDATE diagnostic_meta SET value=?', (str(uuid.uuid4()),))
        self.add(1)
        self.run_tick()
        self.assertEqual(self.total(), 2)
        self.assertIn('source_stream_changed', [g['reason'] for g in self.result()['coverageGaps']])

    def test_sequence_reset_replayed_ids_are_not_double_counted(self):
        event_id = self.add(50)
        self.run_tick()
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.execute('DELETE FROM diagnostic_events')
        self.add(1, event_id=event_id)
        self.add(2)
        result = self.run_tick()
        self.assertEqual(result['duplicateEvents'], 1)
        self.assertEqual(self.total(), 2)
        self.assertIn('source_sequence_reset', [g['reason'] for g in self.result()['coverageGaps']])

    def test_same_stream_replacement_refilled_past_cursor_is_detected(self):
        for i in range(1, 6):
            self.add(i)
        self.run_tick()
        with contextlib.closing(sqlite3.connect(self.source)) as con, con:
            con.execute('DELETE FROM diagnostic_events')
        for i in range(1, 11):
            self.add(i)
        result = self.run_tick()
        self.assertEqual(result['processedEvents'], 10)
        self.assertEqual(self.total(), 15)
        self.assertIn('source_cursor_identity_changed', [g['reason'] for g in self.result()['coverageGaps']])

    def test_corrupt_nested_enum_fields_skip_required_or_collapse_optional(self):
        self.add(1, type={})
        self.add(2, kind=[])
        self.add(3, actor={}, source=[], outcome={}, errorCode=[], stage={},
                 failureReason=[], workDisposition={}, workOperation=[])
        result = self.run_tick()
        self.assertEqual((result['invalidEvents'], result['processedEvents'], result['cursor']), (2, 1, 3))
        self.assertEqual(self.total(), 1)
        row = self.result()['hourly'][0]
        self.assertEqual((row['provider'], row['stage'], row['actor']), ('other', 'none', 'unknown'))
        self.assertEqual(self.run_tick()['processedEvents'], 0)

    def test_capacity_floor_excludes_old_replayed_event_after_id_eviction(self):
        old_max = collector.MAX_SEEN
        collector.MAX_SEEN = 2
        try:
            event_id = self.add(1, at=NOW - 3000)
            self.add(2, at=NOW - 2000)
            self.add(3, at=NOW - 1000)
            self.run_tick()
            self.add(4, at=NOW - 3000, event_id=event_id)
            result = self.run_tick()
            self.assertEqual(result['lateEvents'], 1)
            self.assertEqual(self.total(), 3)
            self.assertEqual(self.result()['deduplicationFloorAt'], NOW - 3000)
        finally:
            collector.MAX_SEEN = old_max

    def test_observation_transaction_rolls_back_cursor_with_aggregates(self):
        self.add(1)
        self.add(2)
        original = collector.project_event
        calls = 0
        def broken(*args):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise ValueError('synthetic processing interruption')
            return original(*args)
        collector.project_event = broken
        try:
            with self.assertRaises(ValueError):
                self.run_tick()
        finally:
            collector.project_event = original
        self.assertEqual(self.total(), 0)
        self.assertEqual(self.run_tick()['processedEvents'], 2)
        self.assertEqual(self.total(), 2)

    def test_version_attribution_never_backfills_package_version(self):
        self.add(1)
        self.run_tick()
        self.add(2, at=NOW + 1)
        self.run_tick(now=NOW + 10)
        self.package.write_text(json.dumps({'version': '0.9.7'}))
        self.add(3, at=NOW + 20)
        self.run_tick(now=NOW + 30)
        self.add(4, at=NOW + 31)
        self.add(5, at=NOW - 500, runtimeVersion='0.9.5')
        self.run_tick(now=NOW + 40)
        versions = {}
        for row in self.result()['hourly']:
            versions[row['runtimeVersion']] = versions.get(row['runtimeVersion'], 0) + row['events']
        self.assertEqual(versions, {'unknown': 2, '0.9.6': 1, '0.9.7': 1, '0.9.5': 1})

    def test_allowlist_does_not_retain_secrets_or_task_content(self):
        secret = 'sk-protected-private-information-1234'
        self.add(1, source=secret, prompt=secret, command=secret, errorCode=secret, stage=secret,
                 failureReason=secret, runtimeVersion=secret, model=secret, parentId=secret)
        self.run_tick()
        self.assertNotIn(secret, json.dumps(self.result()))
        self.assertNotIn(secret.encode(), (self.state / 'efficiency.sqlite').read_bytes())
        row = self.result()['hourly'][0]
        self.assertEqual((row['provider'], row['stage'], row['errorCode']), ('other', 'none', 'none'))

    def test_task_contention_is_distinct_from_provider_quota(self):
        for seq, code in enumerate(('task_busy', 'quota'), 1):
            self.add(seq, outcome='failed', errorCode=code, failureReason='task_busy' if seq == 1 else None)
        self.run_tick()
        self.assertCountEqual([(row['errorCode'], row['failureReason']) for row in self.result()['hourly']],
                              [('task_busy', 'task_busy'), ('quota', 'none')])

    def test_aggregates_output_and_shadow_events_through_the_existing_projection(self):
        build = 'd' * 64
        turn = str(uuid.uuid4())
        private_text = 'private-stream-text-and-tool-arguments'
        self.add(1, type='request.first_text', durationMs=15.5, runtimeVersion='0.10.89',
                 outputDelivery='sse', turnId=turn, runtimeBuild=build, text=private_text, outputTokens=300)
        self.add(2, type='request.first_tool', durationMs=25, runtimeVersion='0.10.89',
                 outputDelivery='json', arguments=private_text, inputTokens=500)
        self.add(3, type='route.shadow', durationMs=None, runtimeVersion='0.10.89',
                 shadowSource='kilo', routingPolicy='cost-shadow-v1')
        self.add(4, type='request.output', durationMs=50, runtimeVersion='0.9.6')

        self.assertEqual(self.run_tick()['processedEvents'], 4)
        report = self.result()
        self.assertEqual(report['version'], 1)
        rows = {row['type']: row for row in report['hourly']}
        self.assertEqual((rows['request.first_text']['durationSumMs'], rows['request.first_tool']['durationSumMs']), (15.5, 25))
        self.assertEqual(rows['route.shadow']['durationCount'], 0)
        self.assertEqual(rows['request.output']['runtimeVersion'], '0.9.6')
        for event_type in ('request.first_text', 'request.first_tool', 'route.shadow'):
            row = rows[event_type]
            self.assertEqual((row['runtimeVersion'], row['provider'], row['events']), ('0.10.89', 'runcrate', 1))
            for field in ('shadowSource', 'turnId', 'runtimeBuild', 'outputDelivery', 'routingPolicy'):
                self.assertNotIn(field, row)
        archive = (self.state / 'efficiency.sqlite').read_bytes()
        for value in (turn, build, private_text):
            self.assertNotIn(value.encode(), archive)

    def test_duration_histograms_tokens_and_unknown_counts(self):
        self.add(1, type='attempt.finish', durationMs=5, inputTokens=12, outputTokens=8)
        self.add(2, type='attempt.finish', durationMs=6)
        self.add(3, type='request.finish', durationMs=4000000, inputTokens=100, outputTokens=100)
        self.run_tick()
        rows = self.result()['hourly']
        attempt = next(r for r in rows if r['type'] == 'attempt.finish')
        self.assertEqual((attempt['durationCount'], attempt['durationSumMs']), (2, 11))
        self.assertEqual(attempt['histogram'][1:3], [1, 1])
        self.assertEqual((attempt['inputTokensKnownEvents'], attempt['inputTokensSum']), (1, 12))
        request = next(r for r in rows if r['type'] == 'request.finish')
        self.assertEqual(request['histogram'][-1], 1)
        self.assertEqual(request['inputTokensKnownEvents'], 0)

    def test_work_stage_counts_are_separate_from_task_completion(self):
        self.add(1, type='work.finish', stage='verification', workDisposition='reused')
        self.run_tick()
        row = self.result()['hourly'][0]
        self.assertEqual((row['type'], row['stage'], row['workDisposition']), ('work.finish', 'verification', 'reused'))
        self.assertFalse(any(r['stage'] == 'task' for r in self.result()['hourly']))

    def test_concurrent_collectors_do_not_double_count(self):
        for i in range(1, 21):
            self.add(i)
        self.run_tick(max_events=1)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: self.run_tick(), range(2)))
        self.assertEqual(sum(r['processedEvents'] for r in results), 19)
        self.assertEqual(self.total(), 20)

    def test_invalid_events_advance_cursor_without_storing_payload(self):
        self.add(1, kind='bad', durationMs=float('nan'))
        self.add(2)
        result = self.run_tick()
        self.assertEqual((result['invalidEvents'], result['cursor']), (1, 2))
        self.assertEqual(self.total(), 1)

    def test_marker_id_is_idempotent_and_does_not_relabel_history(self):
        self.add(1)
        self.run_tick()
        ident = str(uuid.uuid4())
        collector.marker(self.state, 'baseline', '0.9.6', ident, NOW)
        collector.marker(self.state, 'baseline', '0.9.6', ident, NOW + 1)
        self.assertEqual(len(self.result()['markers']), 1)
        self.assertEqual(self.result()['hourly'][0]['runtimeVersion'], 'unknown')
        with self.assertRaises(ValueError):
            collector.marker(self.state, 'release', '0.9.7', ident, NOW + 1)

    def test_symlink_and_nonprivate_output_are_rejected(self):
        real = self.root / 'real'
        real.mkdir(mode=0o700)
        self.state.symlink_to(real)
        with self.assertRaises(ValueError):
            self.run_tick()
        self.state.unlink()
        self.state.mkdir(mode=0o755)
        self.state.chmod(0o755)  # Ensure the fixture is nonprivate even under umask 077.
        with self.assertRaises(ValueError):
            self.run_tick()

    def test_symlink_output_file_and_source_are_rejected(self):
        self.state.mkdir(mode=0o700)
        (self.state / 'efficiency.sqlite').symlink_to(self.source)
        with self.assertRaises(ValueError):
            self.run_tick()
        (self.state / 'efficiency.sqlite').unlink()
        linked = self.root / 'linked.db'
        linked.symlink_to(self.source)
        with self.assertRaises(ValueError):
            collector.collect(linked, self.state, now=NOW)

    def test_errors_do_not_print_source_paths(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code = collector.main(['--once', '--database', str(self.root / 'secret.db'), '--state-directory', str(self.state)])
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(err.getvalue()), {'version': 1, 'error': 'collection_failed'})

    def test_schema_parity_with_typescript_and_registry(self):
        repo = Path(__file__).resolve().parent.parent
        types_ts = (repo / 'src/local/diagnostic-types.ts').read_text(encoding='utf-8')
        metrics_ts = (repo / 'src/local/diagnostic-metrics.ts').read_text(encoding='utf-8')
        registry_ts = (repo / 'src/registry.ts').read_text(encoding='utf-8')
        adapters = json.loads((repo / 'registry/adapters.json').read_text(encoding='utf-8'))
        v5_apps = json.loads((repo / 'registry/v5-apps.json').read_text(encoding='utf-8'))

        def ts_strings(source, name):
            match = re.search(rf'export const {re.escape(name)}\s*=\s*\[(.*?)\]\s*as const', source, re.S)
            self.assertIsNotNone(match, f'Missing {name} in TypeScript source')
            body = re.sub(r'//[^\n]*', '', match.group(1))
            return set(re.findall(r"'([^']+)'", body))

        expected_types = (
            ts_strings(types_ts, 'diagnosticTypes')
            | ts_strings(types_ts, 'detailTypes')
            | ts_strings(types_ts, 'observationTypes')
        )
        self.assertEqual(collector.TYPES, expected_types)
        self.assertEqual(collector.KINDS, ts_strings(types_ts, 'diagnosticKinds'))
        self.assertEqual(collector.STAGES, ts_strings(types_ts, 'diagnosticStages'))
        self.assertEqual(collector.DISPOSITIONS, ts_strings(types_ts, 'diagnosticWorkDispositions'))
        self.assertEqual(collector.ERRORS, ts_strings(types_ts, 'diagnosticErrors'))
        self.assertEqual(collector.FAILURES, ts_strings(types_ts, 'diagnosticFailureReasons'))
        self.assertNotIn('checkpoint', collector.STAGES)
        self.assertFalse(hasattr(collector, 'OPERATIONS'))

        bounds_match = re.search(r'export const DIAGNOSTIC_LATENCY_BOUNDS_MS\s*=\s*\[(.*?)\]\s*as const', metrics_ts, re.S)
        self.assertIsNotNone(bounds_match)
        self.assertEqual(list(collector.BINS_MS), [int(x) for x in re.findall(r'\d+', bounds_match.group(1))])

        disabled_match = re.search(r'export const disabledAdapters\s*=\s*new Set\(\[(.*?)\]\)', registry_ts, re.S)
        disabled = set(re.findall(r"'([^']+)'", disabled_match.group(1))) if disabled_match else set()
        builtin_match = re.search(r'const BUILTIN_ADAPTERS:.*?=\s*\{(.*?)\n\};', registry_ts, re.S)
        self.assertIsNotNone(builtin_match)
        builtin_ids = set(re.findall(r"^\s*(?:'([a-z0-9-]+)'|([a-z0-9-]+))\s*:\s*\{", builtin_match.group(1), re.M))
        shipped_ids = {(a or b) for a, b in builtin_ids} - disabled

        historical_providers = {'codex', 'cheapllm'}
        active_ids = {entry['id'] for entry in adapters['adapters']} | {entry['id'] for entry in v5_apps['adapters']}
        self.assertEqual(collector.PROVIDERS, active_ids | shipped_ids | historical_providers)

    def test_upgrade_merges_legacy_hourly_keys_and_preserves_historical_checkpoint_rows(self):
        hour = (NOW - 1000) // 3600000 * 3600000
        bins = len(collector.BINS_MS) + 1
        hist_legacy = [0] * bins
        hist_legacy[6] = 2
        hist_ckpt = [0] * bins
        hist_ckpt[3] = 1
        first_id = self.add(1, at=NOW - 2000, durationMs=120)
        second_id = self.add(2, at=NOW - 1500, durationMs=150)

        con = collector.open_state(self.state)
        try:
            with con:
                legacy_request_dims = json.dumps(
                    ['unknown', 'user', 'client', 'runcrate', 'request.finish', 'passed', 'none', 'none', 'none', 'none', 'none'],
                    separators=(',', ':'),
                )
                legacy_checkpoint_dims = json.dumps(
                    ['0.9.5', 'maintenance', 'worker', 'other', 'work.finish', 'passed', 'none', 'none', 'checkpoint', 'fresh', 'checkpoint_write'],
                    separators=(',', ':'),
                )
                con.execute(
                    'INSERT INTO hourly VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                    (hour, legacy_request_dims, 2, 2, 270.0, json.dumps(hist_legacy), 0, 0, 0, 0, 150.0),
                )
                con.execute(
                    'INSERT INTO hourly VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                    (hour, legacy_checkpoint_dims, 1, 1, 20.0, json.dumps(hist_ckpt), 0, 0, 0, 0, 20.0),
                )
                con.execute('INSERT INTO seen VALUES(?,?,?)', (self.stream, first_id, NOW - 2000))
                con.execute('INSERT INTO seen VALUES(?,?,?)', (self.stream, second_id, NOW - 1500))
                con.execute(
                    'INSERT INTO streams VALUES(?,?,?,?,?,?,?)',
                    (self.stream, 2, NOW - 2000, NOW - 1000, '0.9.6', NOW, collector.cursor_fingerprint(second_id)),
                )
                con.execute("INSERT INTO meta VALUES('active_stream',?)", (self.stream,))
        finally:
            con.close()

        self.add(3, at=NOW - 1000, durationMs=100)
        tick = self.run_tick()
        self.assertEqual(tick['processedEvents'], 1)

        rows = self.result()['hourly']
        request_rows = [r for r in rows if r['type'] == 'request.finish']
        self.assertEqual(len(request_rows), 1)
        self.assertEqual(request_rows[0]['events'], 3)
        self.assertEqual(request_rows[0]['durationCount'], 3)
        self.assertEqual(request_rows[0]['durationSumMs'], 370.0)
        self.assertEqual(request_rows[0]['durationMaxMs'], 150.0)
        self.assertEqual(sum(request_rows[0]['histogram']), 3)
        self.assertNotIn('workOperation', request_rows[0])

        checkpoint_rows = [r for r in rows if r['stage'] == 'checkpoint']
        self.assertEqual(len(checkpoint_rows), 1)
        self.assertEqual(checkpoint_rows[0]['workOperation'], 'checkpoint_write')
        self.assertEqual(checkpoint_rows[0]['workDisposition'], 'fresh')
        self.assertEqual(checkpoint_rows[0]['events'], 1)


if __name__ == '__main__':
    unittest.main()
