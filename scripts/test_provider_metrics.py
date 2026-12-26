"""Offline fixtures for provider_metrics.py."""
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('metrics', Path(__file__).with_name('provider_metrics.py'))
metrics = importlib.util.module_from_spec(spec)
spec.loader.exec_module(metrics)
BUILD = 'a' * 64


class ProviderMetricsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name).resolve() / 'diagnostics.db'
        self.db = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.execute('CREATE TABLE diagnostic_events(seq INTEGER PRIMARY KEY,at INTEGER,data TEXT)')

    def event(self, at, event='attempt.finish', outcome='failed', **extra):
        data = dict(version=1, type=event, kind='user', source='kilo', outcome=outcome,
                    runtimeBuild=BUILD, requestId='private-request', attemptId=str(at),
                    errorCode='quota', providerFailureCause='exhausted', message='private-message')
        data.update(extra)
        self.db.execute('INSERT INTO diagnostic_events(at,data) VALUES(?,?)', (at, json.dumps(data)))

    def test_overlapping_attempts_checks_and_repeat_signals(self):
        self.event(10)
        self.event(11, 'attempt.start', attemptId='first')
        self.event(12, kind='maintenance')
        self.event(13, outcome='passed', attemptId='first')
        self.event(14, 'transport.finish', 'passed', endpointLabel='models')
        self.event(15, 'transport.finish', 'passed', endpointLabel='account')
        self.event(16, outcome='passed', source='numes')
        self.event(17, 'attempt.start', attemptId='later')
        self.event(20, outcome='passed', attemptId='later')
        self.event(21)
        result = metrics.report(self.path)['providers']['kilo']
        self.assertEqual(result['recovery'], dict(episodes=2, possiblyLeftCensored=1,
                         rightCensored=1, recovered=1, medianToObservedSuccessMs=10))
        self.assertEqual(result['healthChecks'], {'account': {'passed': 1}, 'models': {'passed': 1}})
        self.assertEqual(result['attempts']['maintenance']['exhausted'], 1)
        self.assertEqual(result['attempts']['user']['passRate'], 0.5)

    def test_traffic_health_and_quota_categories(self):
        self.event(10, 'request.finish', 'passed')
        self.event(11, providerFailureCause='transient', httpStatus=429)
        self.event(12, providerFailureCause=None, httpStatus=429)
        self.event(13, failureReason='local_pacing')
        self.event(14, outcome='cancelled')
        self.event(15, 'transport.finish', 'passed', source='numes', endpointLabel='account')
        self.event(16, source='private-source')
        before = self.path.read_bytes()
        result = metrics.report(self.path)
        self.assertEqual(before, self.path.read_bytes())
        self.assertNotIn('private', json.dumps(result))
        self.assertNotIn(BUILD, json.dumps(result))
        self.assertEqual(result['unattributedAttempts'], 1)
        self.assertEqual(result['userRequests'], {'passed': 1})
        self.assertEqual(result['providers']['numes']['attempts'], {})
        row = result['providers']['kilo']
        self.assertEqual(row['recovery']['episodes'], 0)
        self.assertEqual(row['attempts']['user'], dict(failed=3, transientQuota=1, otherQuota=1,
                                                       localGuard=1, cancelled=1, passRate=0))

    def test_adventure_filters_by_request_start(self):
        for i, (caller, endpoint) in enumerate([('claude-code', 'messages'), ('claude-code', 'chat'),
                                                ('other', 'messages'), (None, 'chat'), ('claude-code', 'messages')]):
            self.event(i, 'request.start', actor='client' if i < 4 else 'probe', caller=caller, endpoint=endpoint, requestId=str(i))
            self.event(10 + i, requestId=str(i))
            self.event(20 + i, 'request.finish', requestId=str(i))
        self.event(30, kind='maintenance', requestId='0')
        result = metrics.report(self.path, adventure=True)
        self.assertEqual(result['userRequests'], {'failed': 1})
        self.assertEqual(result['providers']['kilo']['attempts'], {
            'user': dict(failed=1, exhausted=1, passRate=0)})
        self.assertEqual(metrics.report(self.path, since=1, adventure=True)['providers'], {})

    def test_window_build_and_missing_start(self):
        self.event(9, outcome='passed')
        self.event(10)
        self.event(11, 'attempt.start', attemptId='elsewhere', runtimeBuild='b' * 64)
        self.event(12, outcome='passed', attemptId='elsewhere')
        self.event(13, 'attempt.start', attemptId='edge')
        self.event(14, outcome='passed', attemptId='edge')
        row = metrics.report(self.path, 10, 14, BUILD)['providers']['kilo']
        self.assertEqual(row['attempts']['user']['passed'], 1)
        self.assertEqual(row['recovery']['possiblyLeftCensored'], 1)
        self.assertEqual(row['recovery']['rightCensored'], 1)
        self.assertIsNone(row['recovery']['medianToObservedSuccessMs'])
        self.assertEqual(metrics.report(self.path, 15, 16)['providers'], {})
        with self.assertRaises(ValueError):
            metrics.report(self.path, 12, 12)
        with self.assertRaises(ValueError):
            metrics.report(self.path, build='')


if __name__ == '__main__':
    unittest.main()
