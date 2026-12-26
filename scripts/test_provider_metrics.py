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


    def test_routing_scope_totals_are_anonymous_and_separate(self):
        self.db.execute("""CREATE TABLE routing_capacity_usage(
            bucket INTEGER, source TEXT, scope TEXT, passed INTEGER, failed INTEGER,
            cancelled INTEGER, rate_limited INTEGER, in_tokens INTEGER, out_tokens INTEGER,
            unknown_in INTEGER, unknown_out INTEGER)""")
        for minute, scope in enumerate(['a', 'a', 'a', 'b', '', 'c']):
            self.db.execute('INSERT INTO routing_capacity_usage VALUES(?,?,?,?,1,0,1,100,2,?,0)',
                            (minute*60000, 'kilo', 'account:'+scope*64 if scope else '', 2, minute == 1))
        before = self.path.read_bytes()
        result = metrics.report(self.path, 10, 310000, BUILD, True, routing_database=self.path)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(result['providers'], {})
        usage = result['routingUsage']
        self.assertFalse(usage['buildFiltered'])
        self.assertNotIn('a'*64, json.dumps(result))
        a, b, unknown = usage['scopes']
        self.assertEqual(a['activeMinutes'], 2)
        self.assertEqual(a['completeInputMinutes'], 1)
        self.assertEqual(a['passed'], 4)
        self.assertEqual(b['category'], 'account')
        self.assertEqual(unknown['category'], 'unknown')

    def test_capacity_pairing_scope_privacy_and_censoring(self):
        model = 'particle-ai/particle-1:free'
        for i, scope in enumerate('aba'):
            args = dict(attemptId=str(i), quotaScope='account:'+scope*64)
            self.event(i*10, 'attempt.start', **args)
            self.event(i*10+1, 'attempt.dispatch', source=None, model=model, **args)
            self.event(i*10+2, 'transport.finish', endpointLabel='chat.completions',
                       httpStatus=429, retryAfterSeconds=60, **args)
            self.event(i*10+3, outcome='passed' if i == 1 else 'failed', **args)
        self.event(35, 'attempt.finish', outcome='passed', model='private-model', hadToolCalls=True)
        self.event(36, 'attempt.finish', errorCode='logged_out')
        self.event(37, 'attempt.finish', failureReason='local_busy')
        self.event(38, 'attempt.finish', providerFailureCause='transient')
        result = metrics.report(self.path, 0, 60000, capacity_window_minutes=1)['capacity']
        self.assertNotIn('private', json.dumps(result))
        a, b, unknown = result['routes']
        self.assertEqual(a['model'], model)
        self.assertNotEqual(a['quotaScopeBucket'], b['quotaScopeBucket'])
        self.assertEqual(a['attemptsWithHttp429'], 2)
        self.assertEqual(a['serverRetryAfterSeconds']['median'], 60)
        self.assertEqual(a['recovery']['rightCensored'], 1)
        self.assertEqual(a['recovery']['recovered'], 0)
        self.assertEqual(unknown['quotaScopeBucket'], 'unknown')
        self.assertEqual(unknown['outcomes'], dict(auth=1, passed=1, localGuard=1, transientQuota=1))
        self.assertEqual(unknown['tools']['repliesWithCalls'], 1)
        self.assertIsNone(unknown['tools']['constrainedPassRate'])

    def test_model_rotation_and_missing_dispatch_do_not_leak_into_forecast(self):
        for i, model in enumerate(['particle-ai/particle-1:free', 'deepseek-v4.1-flash:free']):
            self.event(i, 'attempt.dispatch', source=None, attemptId='mixed', model=model)
        self.event(2, outcome='passed', attemptId='mixed', model=model)
        self.event(3, outcome='passed', model=model)
        self.event(4, 'transport.finish', endpointLabel='account', retryAfterSeconds=5,
                   httpStatus=429, attemptId='later')
        self.event(5, attemptId='later')
        result = metrics.report(self.path, 0, 100000, capacity_window_minutes=1)['capacity']
        unknown, served = result['routes']
        self.assertEqual(unknown['model'], 'unknown')
        self.assertEqual(unknown['dispatches'], 2)
        self.assertEqual(unknown['attemptsWithHttp429'], 0)
        self.assertEqual(unknown['serverRetryAfterSeconds']['samples'], 0)
        self.assertEqual(served['model'], model)
        self.assertEqual(served['missingDispatchModel'], 1)
        self.assertEqual(served['forecast']['heldOutBySelection'], {})

    def test_frozen_predictions_exclude_silence_and_partial_windows(self):
        for i in [0, 1, 2, 4, 6, 8]:
            at = i*60000
            args = dict(requestId=str(i), attemptId=str(i))
            self.event(at, 'route.selection', reason='sticky' if i != 6 else 'weighted', **args)
            self.event(at+1, 'attempt.start', **args)
            self.event(at+2, 'attempt.dispatch', source=None, model='particle-ai/particle-1:free', **args)
            self.event(at+3, outcome='passed' if i < 4 else 'failed', codingToolTurn=True,
                       dispatchedToolCallPassed=i < 4, inputTokens=100 if i < 4 else None, **args)
        result = metrics.report(self.path, 0, 490000, capacity_window_minutes=1)['capacity']
        self.assertEqual(result['completeWindows'], 8)
        row = result['routes'][0]
        self.assertEqual(row['tools']['constrainedPassRate'], .5)
        score = row['forecast']
        self.assertEqual(score['trainingInactiveWindows'], 1)
        self.assertEqual(score['heldOutInactiveWindows'], 2)
        self.assertEqual(score['successesPerActiveMinute']['predictedMedian'], 1)
        self.assertEqual(score['successesPerActiveMinute']['meanAbsoluteError'], 1)
        self.assertEqual(score['inputTokensPerActiveMinute']['predictedMedian'], 100)
        self.assertIsNone(score['inputTokensPerActiveMinute']['meanAbsoluteError'])
        self.assertEqual(score['heldOutBySelection']['sticky']['brier'], 1)
        self.assertIsNone(score['heldOutBySelection']['weighted']['brier'])
        self.assertEqual(score['recovery']['heldOut']['rightCensored'], 1)


if __name__ == '__main__':
    unittest.main()
