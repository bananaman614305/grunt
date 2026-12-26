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

With --capacity-window-minutes, user attempts are bucketed by finish time.
The first half of complete windows trains a frozen descriptive baseline. Rates
use the full duration of windows with traffic. Token rates require usage on
every attempt. Empirical min/max and forecasts require three samples and are
not confidence intervals or guarantees. Brier scores use only later starts.
Route forecasts require a retained dispatch with one public model. Detail
retention is selective. Served-only observations inform descriptive totals.
Account slots do not identify quota. Current v1 events lack scope keys.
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
SELECTION = """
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
)
"""
ROWS = SELECTION + """, paired AS (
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


# attempt.dispatch carries no source. Pair within request and attempt, and
# reject ambiguous rotations. Never export opaque scope or request identifiers.
CAPACITY_ROWS = SELECTION + """
, traffic AS (
  SELECT *, json_extract(data,'$.requestId') AS req, json_extract(data,'$.attemptId') AS aid
  FROM selected WHERE kind='user'
    AND event IN ('attempt.start','attempt.finish','attempt.dispatch','route.selection','transport.finish')
    AND (:adventure = 0 OR json_extract(data,'$.requestId') IN (SELECT request_id FROM cohort))
), selections AS (
  SELECT req, provider, min(json_extract(data,'$.reason')) AS choice, min(at) AS chosen
  FROM traffic WHERE event='route.selection' GROUP BY req,provider HAVING count(*)=1
), paired AS (
  SELECT *,
    min(at) FILTER (WHERE event='attempt.start') OVER w AS started,
    count(*) FILTER (WHERE event='attempt.dispatch') OVER w AS dispatches,
    count(json_extract(data,'$.model')) FILTER (WHERE event='attempt.dispatch') OVER w AS namedDispatches,
    min(json_extract(data,'$.model')) FILTER (WHERE event='attempt.dispatch') OVER w AS firstModel,
    max(json_extract(data,'$.model')) FILTER (WHERE event='attempt.dispatch') OVER w AS lastModel,
    max(json_extract(data,'$.retryAfterSeconds')) FILTER (
      WHERE event='transport.finish' AND json_extract(data,'$.endpointLabel')='chat.completions'
    ) OVER w AS serverDelay,
    max(json_extract(data,'$.httpStatus')=429) FILTER (
      WHERE event='transport.finish' AND json_extract(data,'$.endpointLabel')='chat.completions'
    ) OVER w AS limited
  FROM traffic
  WINDOW w AS (PARTITION BY req,aid ORDER BY at,seq ROWS UNBOUNDED PRECEDING)
), finishes AS (
  SELECT *, json_extract(data,'$.quotaScope') AS scope
  FROM paired WHERE event='attempt.finish'
)
SELECT at, provider, CASE WHEN aid IS NOT NULL AND req IS NOT NULL THEN started END AS started,
  CASE WHEN chosen<=started THEN choice END AS choice,
  CASE WHEN aid IS NOT NULL AND req IS NOT NULL THEN dispatches ELSE 0 END AS dispatches,
  CASE WHEN aid IS NOT NULL AND req IS NOT NULL AND namedDispatches=dispatches AND firstModel=lastModel THEN firstModel END AS dispatched,
  CASE WHEN aid IS NOT NULL AND req IS NOT NULL THEN serverDelay END AS serverDelay,
  CASE WHEN aid IS NOT NULL AND req IS NOT NULL THEN limited END AS limited,
  CASE WHEN substr(scope,1,instr(scope,':')-1) IN ('account','ip','provider')
    AND length(scope)-instr(scope,':')=64 AND substr(scope,instr(scope,':')+1) NOT GLOB '*[^0-9a-f]*'
    THEN dense_rank() OVER (PARTITION BY provider ORDER BY scope) END AS scopeBucket,
  json_extract(data,'$.model') AS served, json_extract(data,'$.outcome') AS outcome,
  json_extract(data,'$.failureReason') AS reason, json_extract(data,'$.errorCode') AS error,
  json_extract(data,'$.providerFailureCause') AS cause, json_extract(data,'$.inputTokens') AS tokens,
  json_extract(data,'$.codingToolTurn') AS tools, json_extract(data,'$.hadToolCalls') AS calls,
  json_extract(data,'$.dispatchedToolCallPassed') AS expected
FROM finishes LEFT JOIN selections USING(req,provider) ORDER BY at,seq
"""


def public_models():
    registry = Path(__file__).resolve().parents[1] / 'registry'
    aliases = {alias for model in json.loads((registry / 'models.json').read_text())
               for alias in model.get('aliases', [])}
    aliases.update(a.get('model') for a in json.loads((registry / 'adapters.json').read_text())['adapters'])
    for route in json.loads((registry / 'openai-routes.json').read_text()).values():
        aliases.update(route.get('servedModelAliases', []))
    return aliases - {None}


def classification(row):
    if row['outcome'] != 'failed':
        return row['outcome']
    if row['reason'] in ('local_pacing', 'local_busy'):
        return 'localGuard'
    if row['error'] == 'logged_out' or row['cause'] == 'auth_invalid':
        return 'auth'
    if row['error'] == 'quota':
        return {'exhausted': 'exhausted', 'transient': 'transientQuota'}.get(row['cause'], 'otherQuota')
    return 'otherFailure'


def observed(values):
    return dict(samples=len(values), median=median(values) if values else None,
                # Empirical spread only. A single burst cannot establish a range.
                observedRange=[min(values), max(values)] if len(values) >= 3 else None)


def evidence(rows):
    counts = Counter(map(classification, rows))
    recovery = Episodes()
    for r in rows:
        recovery.observe(r['at'], r['started'], classification(r) == 'exhausted', r['outcome'] == 'passed')
    starts = sorted(r['started'] for r in rows if r['started'] is not None
                    and classification(r) not in ('localGuard', 'skipped'))
    tools = [r for r in rows if r['tools'] == 1]
    expected = [r['expected'] for r in rows if r['expected'] in (0, 1)]
    passed = [r for r in rows if r['outcome'] == 'passed']
    inputs = [r['tokens'] for r in rows if observer.token_count(r['tokens'])]
    return dict(attempts=len(rows), outcomes=counts, dispatches=sum(r['dispatches'] for r in rows),
                passedWithDispatch=sum(bool(r['dispatches']) for r in passed),
                missingDispatch=sum(not r['dispatches'] for r in rows),
                missingStart=sum(r['started'] is None for r in rows),
                missingQuotaScope=sum(r['scopeBucket'] is None for r in rows),
                attemptsWithHttp429=sum(r['limited'] == 1 for r in rows),
                serverRetryAfterSeconds=observed([r['serverDelay'] for r in rows
                                                  if observer.token_count(r['serverDelay'])]),
                attemptStartSpacingMs=observed([b-a for a, b in zip(starts, starts[1:])]),
                inputTokens=dict(observed(inputs), totalReported=sum(inputs), missing=len(rows)-len(inputs)),
                recovery=dict(recovery.summary(), toObservedSuccessMs=observed(recovery.elapsed)),
                tools=dict(codingTurns=len(tools), unknownTurn=sum(r['tools'] is None for r in rows),
                           repliesWithCalls=sum(r['calls'] == 1 for r in passed),
                           repliesWithoutCalls=sum(r['calls'] == 0 for r in passed),
                           repliesUnknown=sum(r['calls'] is None for r in passed),
                           constrainedPassed=sum(expected), constrainedEvaluated=len(expected),
                           constrainedPassRate=sum(expected)/len(expected) if expected else None))


def estimate(rows, since, width, windows):
    # Score frozen predictions on later complete windows only. No credit for
    # silence, and no use of post-response served model for prediction.
    split = windows // 2
    buckets = defaultdict(list)
    for r in rows:
        index = (r['at'] - since) // width
        if index < windows:
            buckets[index].append(r)
    train = [r for i, batch in buckets.items() if i < split for r in batch]
    test = [r for i, batch in buckets.items() if i >= split for r in batch
            if r['started'] is not None and r['started'] >= since + split * width]

    def rates(early, tokens=False):
        for i, batch in buckets.items():
            if (i < split) != early:
                continue
            if tokens and not all(observer.token_count(r['tokens']) for r in batch):
                continue
            total = sum(r['tokens'] if tokens else r['outcome'] == 'passed' for r in batch)
            yield total * 60000 / width

    def forecast(tokens):
        early, late = list(rates(True, tokens)), list(rates(False, tokens))
        prediction = median(early) if len(early) >= 3 else None
        bounds = observed(early)['observedRange']
        return dict(training=observed(early), heldOut=observed(late), predictedMedian=prediction,
                    heldOutInsideTrainingRange=sum(bounds[0] <= x <= bounds[1] for x in late)
                    if bounds and late else None,
                    meanAbsoluteError=sum(abs(x-prediction) for x in late)/len(late)
                    if late and prediction is not None else None)

    # Keep episodes that straddle the split censored in training. In the
    # later sample require a new signal. Never infer a reset from idle time.
    def recoveries(batch):
        episodes = Episodes()
        for r in batch:
            episodes.observe(r['at'], r['started'], classification(r) == 'exhausted', r['outcome'] == 'passed')
        return episodes

    training_recovery = recoveries(train)
    later_recovery = recoveries(test)
    durations = training_recovery.elapsed
    prediction = median(durations) if len(durations) >= 3 else None
    errors = [abs(x - prediction) for x in later_recovery.elapsed] if prediction is not None else []
    recovery = dict(training=training_recovery.summary(), heldOut=later_recovery.summary(),
                    predictedMedianMs=prediction, meanAbsoluteErrorMs=sum(errors)/len(errors) if errors else None)

    def choices(batch):
        grouped = defaultdict(list)
        for r in batch:
            if classification(r) in ('localGuard', 'skipped', 'cancelled'):
                continue
            reason = r['choice'] if r['choice'] in ('sticky', 'weighted', 'fallback', 'explicit') else 'unknown'
            grouped[reason].append(int(r['outcome'] == 'passed'))
        return grouped

    scores = {}
    early, late = choices(train), choices(test)
    for choice in sorted(set(early) | set(late)):
        a, b = early[choice], late[choice]
        p = sum(a)/len(a) if len(a) >= 3 else None
        scores[choice] = dict(training=len(a), predictedPassRate=p, heldOut=len(b), passed=sum(b),
                              brier=sum((y-p)**2 for y in b)/len(b) if b and p is not None else None)
    return dict(trainingInactiveWindows=split-sum(i < split for i in buckets),
                heldOutInactiveWindows=windows-split-sum(i >= split for i in buckets),
                successesPerActiveMinute=forecast(False), inputTokensPerActiveMinute=forecast(True),
                recovery=recovery, heldOutBySelection=scores,
                heldOutMissingOrEarlierStart=sum(len(b) for i, b in buckets.items() if i >= split) - len(test))


def capacity(rows, since, until, width, first, last):
    models = public_models()
    groups = defaultdict(list)
    providers = defaultdict(list)
    # Do not score windows outside retained coverage. Keep the requested
    # alignment, and retain partial-window evidence in descriptive totals.
    start = since + max(0, ((first or since)-since+width-1)//width)*width
    windows = max(0, (min(until, (last or 0)+1)-start)//width)
    for r in rows:
        if r['provider'] not in observer.PROVIDERS or r['outcome'] not in observer.OUTCOMES:
            continue
        model = r['dispatched'] if r['dispatches'] else r['served']
        groups[r['provider'], model if model in models else 'unknown', r['scopeBucket']].append(r)
        providers[r['provider']].append(r)

    def analyze(batch, scoped):
        eligible = [r for r in batch if r['at'] >= start and
                    (not scoped or r['dispatched'] in models)]
        return dict(evidence(batch), missingDispatchModel=sum(r['dispatched'] not in models for r in batch),
                    forecast=estimate(eligible, start, width, windows))

    return dict(windowMs=width, alignedStartMs=start, completeWindows=windows,
                forecastBasis='user finishes, route scores require dispatch, token windows require complete usage',
                rangeBasis='observed min/max from at least three samples, no guaranteed capacity or reset',
                heldOutFromMs=start+windows//2*width,
                providers={p: analyze(batch, False) for p, batch in providers.items()},
                routes=[dict(provider=p, model=m, quotaScopeBucket=b or 'unknown', **analyze(batch, True))
                        for (p, m, b), batch in groups.items()])


# The rolling routing store includes maintenance and other builds, with no
# model or request linkage. Group opaque keys here only, never across stores.
SCOPED_USAGE = """
WITH usage AS (
  SELECT *, substr(scope,1,instr(scope,':')-1) AS category,
         substr(scope,instr(scope,':')+1) AS suffix
  FROM routing_capacity_usage WHERE bucket >= ? AND bucket <= ?
), validated AS (
  SELECT *, CASE WHEN category IN ('account','ip','provider')
    AND length(suffix)=64 AND suffix NOT GLOB '*[^0-9a-f]*' THEN scope ELSE '' END AS key
  FROM usage
), minutes AS (
  SELECT bucket, source, key, CASE WHEN key='' THEN 'unknown' ELSE category END AS category,
    sum(passed) AS ok, sum(failed) AS failures, sum(cancelled) AS cancellations,
    sum(rate_limited) AS limited, sum(in_tokens) AS inputs, sum(out_tokens) AS outputs,
    sum(unknown_in) AS missingIn, sum(unknown_out) AS missingOut
  FROM validated GROUP BY source,key,bucket
)
SELECT source, category, count(*) AS activeMinutes, sum(ok) AS passed, sum(failures) AS failed,
  sum(cancellations) AS cancelled, sum(limited) AS rateLimited,
  avg(ok) AS passesPerActiveMinute, sum(inputs) AS reportedInputTokens,
  sum(outputs) AS reportedOutputTokens, sum(missingIn) AS missingInput,
  sum(missingOut) AS missingOutput, count(*) FILTER (WHERE missingIn=0) AS completeInputMinutes,
  avg(inputs) FILTER (WHERE missingIn=0) AS inputTokensPerCompleteActiveMinute
FROM minutes GROUP BY source,key ORDER BY source,category,activeMinutes DESC
"""


def scoped_usage(database, since, until):
    with closing(observer.source_connection(database, time.monotonic() + 10)) as db:
        db.row_factory = sqlite3.Row
        db.execute('BEGIN')
        first, last = db.execute('SELECT min(bucket),max(bucket) FROM routing_capacity_usage').fetchone()
        # Minute edges must be inside the request, excluding the in-progress minute.
        end = min(until, time.time_ns() // 1000000)
        rows = [dict(row) for row in db.execute(SCOPED_USAGE, (since, end-60000))
                if row['source'] in observer.PROVIDERS]
        return dict(buildFiltered=False, adventureOnly=False, modelAvailable=False,
                    retainedFirstBucketMs=first, retainedLastBucketMs=last,
                    basis='one row per scope, all traffic, retained active UTC minutes only', scopes=rows)


def report(database, since=0, until=2**63 - 1, build=None, adventure=False, capacity_window_minutes=None,
           routing_database=None):
    if not 0 <= since < until <= 2**63 - 1 or (build is not None and not re.fullmatch('[a-f0-9]{64}', build)):
        raise ValueError('invalid report filter')
    with closing(observer.source_connection(database, time.monotonic() + 10)) as db:
        db.execute('BEGIN')
        first, last = db.execute('SELECT min(at), max(at) FROM diagnostic_events').fetchone()
        params = dict(since=since, until=until, build=build, adventure=adventure)
        result = summarize(db.execute(ROWS, params))
        if capacity_window_minutes is not None:
            if not capacity_window_minutes > 0 or until == 2**63 - 1:
                raise ValueError('capacity needs a positive window and finite end')
            db.row_factory = sqlite3.Row
            result['capacity'] = capacity(db.execute(CAPACITY_ROWS, params), since, until,
                                          capacity_window_minutes * 60000, first, last)
        result['coverage'] = dict(retainedFromMs=first, retainedThroughMs=last, buildFiltered=build is not None, adventureOnly=adventure,
                                  sinceMs=since or None, untilMs=None if until == 2**63 - 1 else until)
    if routing_database is not None:
        result['routingUsage'] = scoped_usage(routing_database, since, until)
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database', required=True, help='Private diagnostics.db')
    parser.add_argument('--build', help='Exact runtime build digest')
    parser.add_argument('--adventure', action='store_true',
                        help='Only user activity with a claude-code messages request.start in the window')
    parser.add_argument('--since', type=int, default=0)
    parser.add_argument('--until', type=int, default=2**63 - 1)
    parser.add_argument('--capacity-window-minutes', type=int,
                        help='Estimate on first half of complete windows and validate on later windows (requires --until)')
    parser.add_argument('--routing-database', help='Optional private routing-history.db, all builds and clients')
    args = parser.parse_args()
    try:
        print(json.dumps(report(**vars(args)), sort_keys=True, indent=2))
    except (OSError, sqlite3.Error, ValueError):
        parser.error('Unable to read diagnostics or invalid window/build')
