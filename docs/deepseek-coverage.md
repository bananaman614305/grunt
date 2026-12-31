# Measuring full coding days on DeepSeek

The goal is for most everyday users to complete an entire coding day on DeepSeek V4.1 Flash. A day passes when every observed coding request completes on the target family. A fallback to another model, cancellation, failure, unusable reply or missing attribution prevents a pass. A retry on another provider can still pass if the final response comes from the same model family. Keep request coverage and latency alongside day coverage so a single failure does not hide the rest of the day.

These tools use Python 3.11 or newer and local SQLite data. They do not
make provider requests. A response can echo a public model name. The
counters cannot verify model weights, a free balance or acceptance of a
particular edit. Check the participant's free plan and paid fallback
settings separately, before and after the observation period.

## Measure one installation

First check which builds and routing policies wrote to the private journal.
Use the same time zone for each comparison.

```sh
db="$HOME/.config/milo/diagnostics.db"
python3 scripts/deepseek_coverage.py "$db" --list-cohorts
python3 scripts/deepseek_coverage.py "$db" --timezone America/New_York \
  --runtime-build "$BUILD" --routing-policy "$POLICY"
```

Set `BUILD` to the full 64-character digest and `POLICY` to the matching
policy from the list. A single cohort can be selected automatically. For a
mixed journal pass the same pair to the report and each snapshot.
Unlabelled history can be read on its own. Hourly
totals can outlive individual events, so a build may have recorded requests
but no remaining traces for replay.

An operator process and an interactive client can both report user requests.
Even the same build and policy can serve multiple ports. Use separate journals
when the same pair covers different workloads. Label automated replays as
stress tests and keep them out of everyday usage estimates.

The report uses known coding client labels, user requests and the serving model on completion. Dated releases and free suffixes count. An unversioned Flash alias alone cannot establish the version. The report excludes the first and last observed dates from the day denominator. A missing day fraction means there was insufficient coverage. The rolling journal can lose complete traces. Heavy local workloads can turn over the journal in less than a day. Missing usage is counted separately and token totals are lower bounds. The diagnostic schema cannot establish session boundaries. No trace IDs, prompts, tool arguments, keys or provider responses appear in the report.

Read `observed_requests` alongside `target_named_in_response`. Both use all observed coding starts as their denominator. The second count requires exactly one recorded successful attempt, matching the serving source and model within the request interval. The parsed response must explicitly name the model at least once without conflicting labels. A provider can still echo the requested alias. Neither measure proves the weights behind the endpoint or whether an edit was correct.

`target_model_evidence` separates response fields, adapter labels, dispatch selectors, conflicting evidence, older or unknown records, and unmatched or ambiguous attempts. The lower bound credits only consistent response labels. The upper bound also counts unknown and unmatched records, so missing historical evidence stays visible. These are sensitivity bounds. A known fallback or conflicting reply still prevents a full day at either bound. `days_named_in_response` applies the stricter condition to every coding start using the same exclusions as `observed_active_days`. These extra counts apply to the raw journal report. The compact daily archive retains its original label-based measure.

One installation cannot establish the fraction of users who achieve the goal. To assess a population, collect consented complete local day counts, compare users in the same volume bands using observed requests and token demand, and give each user equal weight. Report how many users and days were excluded. Keep the primary volume range open until real usage data supports it. A high request share alone cannot establish whole-day success.

## Retain complete days locally

Use a new private state file per build and policy. Older unscoped archives
cannot be extended safely. Start while the cohort has retained events.
Repeat the snapshot with the same time zone, journal and state file throughout
the study and again after the next local midnight. Choose a cadence short
enough that the rolling journal retains the interval between consecutive reads.
Journal-wide drops and overflow can disqualify an interval even when another
workload caused the loss.

```sh
python3 scripts/retain_deepseek_days.py ~/.config/milo/diagnostics.db ~/.config/milo/coverage.sqlite --timezone America/New_York
```

The archive holds hashed identifiers, event times and classifications on the local machine. Keep it private and delete it when the study ends. Share only aggregate results with consent. The tool compares captured request and attempt events with hourly diagnostic counters. Boundary dates, detected loss, overflow and days without coding starts are excluded. Missing finishes cannot pass. A date without any observed OrcaRouter attempt only describes what the journal recorded. Use the replay below to measure the effect of removing a provider.

Read an existing archive without adding a snapshot or opening the journal.
Omit the time zone to keep the original reporting boundaries. Use a second
zone to compare a local day with a provider's reset window.

```sh
python3 scripts/retain_deepseek_days.py ~/.config/milo/coverage.sqlite --report-only --timezone UTC
```

This groups the original event timestamps and gaps in the selected zone.
It preserves the build and policy stored during capture. The first and last
dates in each zone are still partial. Choose the reporting window before
comparing runs and label it alongside the results.

## Compare people without pooling their requests

Use the same labelled build and routing policy throughout a study. Choose
the dates, volume range, minimum complete days and participant group before
examining the results. The example uses an illustrative range of 20 to 55
coding starts. Omit the volume flags to include all active days. Keep
automated workloads separate from volunteers' interactive coding.

Each consenting participant can summarize a private archive on their own
machine. The default summary contains the shared study settings and nine counts.
It omits individual activity dates, paths, local time zones, prompts and
identifiers. Treat the counts as private, especially in small groups.
Neither command sends data. Keep the original SQLite archive local.

```sh
python3 scripts/deepseek_user_days.py summarize ~/.config/milo/coverage.sqlite \
  --first 2026-12-01 --last 2026-12-14 --min-starts 20 --max-starts 55 > counts.json
python3 scripts/deepseek_user_days.py combine --min-days 3 participants/*.json
```

The dates are inclusive. By default each archive uses its own original
time zone. Use `--utc` when every participant should follow UTC boundaries.
Include exactly one count report per person in the local `participants`
directory. The combiner rejects repeated paths, incompatible settings
and inconsistent totals. Independently copied files cannot be distinguished
from equal counts contributed by different people.

Use `summarize --response-only` for a conservative measure of how often the
service itself named the target. It requires a single successful attempt with
an explicit response label matching the final source and model, within the
request's time range. The archive stores only the additional classification.
The matching attempt and finish must appear together in a snapshot. Older
archives, evicted evidence or conflicting labels can prevent confirmation.
These requests remain in the denominator. The extra count
`unconfirmed_target_requests` in the combined report shows how many target
labels lacked that confirmation. A reported name cannot establish which
weights ran. Do not mix response-only summaries with standard summaries.

Use `combine --min-days 10 --min-day-percent 80` to count people with at
least ten eligible days whose entire workload ran on the target on at least
80% of those days. These values are examples. The
`users_meeting_day_target` result uses an exact comparison with no rounding.

- `mean_user_day_fraction` averages each eligible person's fraction of
  complete coding days on the target family. A person with three such days
  carries as much weight as a person with ten observed days.
- `users_covering_all_eligible_days` measures the stricter goal of every
  eligible day passing. `users_covering_any_eligible_day` is the lower bar
  of at least one passing day. Both use the same participant denominator.
- `days` and `requests` are pooled counts. The separate OrcaRouter breakdown
  omits unknown route histories. Absence of observed use cannot establish
  what would have happened with that route disabled.

A missing fraction means there was no qualifying denominator. Review
excluded users, excluded observed dates, out-of-range days and remaining
days below the minimum alongside the results. Calendar dates without
observations cannot establish inactivity. The counters measure delivery
on a model family. Confirming a specific revision and testing whether an
edit worked require additional evidence.
