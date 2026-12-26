#!/usr/bin/env python3
"""Read retained local diagnostics. No network, writes or event-level output.

Times are Unix milliseconds, [since, until). Attempt pass rates reflect selected
traffic, not uptime. Model/account HTTP checks are separate from inference.
An episode opens on an explicit runtime exhaustion classification, coalescing
repeat signals until a subsequent successful attempt starts after the latest
signal. Times measure first signal to observed success, not quota reset time.
Provider-level observations can span models/accounts. With no preceding success
the onset may predate retention (possibly left censored). With no subsequent
success the episode is right censored. Missing traffic cannot establish downtime.
"""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import importlib.util
import json
from pathlib import Path
import re
import sqlite3
from statistics import median
import time

spec = importlib.util.spec_from_file_location('observer', Path(__file__).with_name('passive-efficiency-collector.py'))
observer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(observer)

# Keep identifiers in SQLite only. Match starts inside the selected window,
# rejecting in-flight successes that might otherwise appear to prove recovery.
ROWS = """
WITH selected AS (
  SELECT seq, at, data, json_extract(data,'$.type') AS event,
         json_extract(data,'$.source') AS provider, json_extract(data,'$.kind') AS kind
  FROM diagnostic_events
  WHERE at >= :since AND at < :until AND json_extract(data,'$.version') = 1
    AND (:build IS NULL OR json_extract(data,'$.runtimeBuild') = :build)
), cohort AS (
  SELECT json_extract(data,'$.requestId') AS request_id FROM selected
  WHERE event='request.start' AND kind='user' AND json_extract(data,'$.caller')='claude-code'
    AND json_extract(data,'$.endpoint')='messages' AND json_extract(data,'$.actor')='client'
), paired AS (
  SELECT *, min(at) FILTER (WHERE event='attempt.start') OVER (
    PARTITION BY provider,kind,json_extract(data,'$.requestId'),json_extract(data,'$.attemptId')
  ) AS started
  FROM selected
  WHERE event IN ('attempt.start','attempt.finish','transport.finish','request.finish')
    AND (:adventure = 0 OR (kind='user' AND json_extract(data,'$.requestId') IN (SELECT request_id FROM cohort)))
)
SELECT at, event, provider, kind, json_extract(data,'$.outcome'),
       json_extract(data,'$.errorCode')='quota', json_extract(data,'$.providerFailureCause'),
       json_extract(data,'$.endpointLabel'), json_extract(data,'$.failureReason'),
       CASE WHEN json_type(data,'$.attemptId')='text' THEN started END
FROM paired WHERE event != 'attempt.start' ORDER BY at,seq
"""


class Episodes:
    def __init__(self):
        self.opened = self.latest = None
        self.prior_pass = False
        self.left = 0
        self.elapsed = []

    def observe(self, at, started, exhausted, passed):
        if exhausted:
            if self.opened is None:
                self.opened = at
                self.left += int(not self.prior_pass)
            self.latest = at
        if passed:
            self.prior_pass = True
            if self.opened is not None and started is not None and self.latest < started <= at:
                self.elapsed.append(at - self.opened)
                self.opened = None

    def summary(self):
        return dict(episodes=len(self.elapsed) + int(self.opened is not None),
                    possiblyLeftCensored=self.left, rightCensored=int(self.opened is not None),
                    recovered=len(self.elapsed),
                    medianToObservedSuccessMs=median(self.elapsed) if self.elapsed else None)


def summarize(rows):
    requests = Counter()
    attempts = defaultdict(lambda: defaultdict(Counter))
    checks = defaultdict(lambda: defaultdict(Counter))
    episodes = defaultdict(Episodes)
    unattributed = 0
    for at, event, provider, kind, outcome, quota, cause, endpoint, reason, started in rows:
        if kind not in observer.KINDS or outcome not in observer.OUTCOMES:
            continue
        if event == 'request.finish':
            if kind == 'user':
                requests[outcome] += 1
            continue
        if provider not in observer.PROVIDERS:
            unattributed += int(event == 'attempt.finish')
            continue
        if event == 'transport.finish':
            if endpoint in ('models', 'account'):
                checks[provider][endpoint][outcome] += 1
            continue
        counts = attempts[provider][kind]
        counts[outcome] += 1
        local = reason in ('local_pacing', 'local_busy')
        if outcome == 'failed' and local:
            counts['localGuard'] += 1
        exhausted = False
        if outcome == 'failed' and quota and not local:
            exhausted = cause == 'exhausted'
            counts[{'exhausted': 'exhausted', 'transient': 'transientQuota'}.get(cause, 'otherQuota')] += 1
        episodes[provider].observe(at, started, exhausted, outcome == 'passed')

    providers = {}
    for provider in sorted(set(attempts) | set(checks)):
        traffic = {}
        for kind, counts in attempts[provider].items():
            decided = counts['passed'] + counts['failed']
            traffic[kind] = dict(counts, passRate=counts['passed'] / decided if decided else None)
        providers[provider] = dict(attempts=traffic, healthChecks=dict(checks[provider]),
                                   recovery=episodes[provider].summary())
    return dict(userRequests=requests, unattributedAttempts=unattributed, providers=providers)


def report(database, since=0, until=2**63 - 1, build=None, adventure=False):
    if not 0 <= since < until <= 2**63 - 1 or (build is not None and not re.fullmatch('[a-f0-9]{64}', build)):
        raise ValueError('invalid report filter')
    with closing(observer.source_connection(database, time.monotonic() + 10)) as db:
        db.execute('BEGIN')
        first, last = db.execute('SELECT min(at), max(at) FROM diagnostic_events').fetchone()
        params = dict(since=since, until=until, build=build, adventure=adventure)
        result = summarize(db.execute(ROWS, params))
        result['coverage'] = dict(retainedFromMs=first, retainedThroughMs=last, buildFiltered=build is not None, adventureOnly=adventure,
                                  sinceMs=since or None, untilMs=None if until == 2**63 - 1 else until)
        return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database', required=True, help='Private diagnostics.db')
    parser.add_argument('--build', help='Exact runtime build digest')
    parser.add_argument('--adventure', action='store_true',
                        help='Only user activity with a claude-code messages request.start in the window')
    parser.add_argument('--since', type=int, default=0)
    parser.add_argument('--until', type=int, default=2**63 - 1)
    args = parser.parse_args()
    try:
        print(json.dumps(report(**vars(args)), sort_keys=True, indent=2))
    except (OSError, sqlite3.Error, ValueError):
        parser.error('Unable to read diagnostics or invalid window/build')
