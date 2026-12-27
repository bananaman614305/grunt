# Measuring provider loss

Measure usable responses per elapsed minute alongside the fraction of completed
requests with usable output. Include backoff and idle time. A client that stops
submitting work after a quota failure can have a high pass rate and low throughput.
Count HTTP 429s on upstream attempts separately from local request errors such as
`task_busy`. A request may try several providers.

## Repeatable offline checks

Run these commands from the repository root with Node 22 and installed dependencies.
The benchmarks use local fixtures. They do not consume provider quota.

```sh
pnpm exec tsx scripts/preferred-outage-benchmark.ts
pnpm exec tsx scripts/shared-outage-benchmark.ts
pnpm exec tsx scripts/shadow-routing-benchmark.ts
pnpm exec vitest run src/local/{preferred-outage,shadow-routing}-benchmark.test.ts
python3 -m unittest discover -s scripts -p 'test_*py'
```

For version comparisons, copy the same two outage scripts into the scripts
directory of each clean checkout. Use identical dependencies when compatible.
The preferred-route fixture runs three 15-minute windows with one request every
15 seconds. The interrupted session loses its route in the middle window. A
fresh session tests eligibility after reset. The fixture fixes the initial
draw, models provider acceptance by virtual time and uses simple text replies.
It cannot establish tool quality, live latency or typical provider capacity.

| Offline outcome | 659f7674 (0.10.90) | 1b58b5b0 (0.10.91) |
| --- | ---: | ---: |
| Preferred route lost, alternatives available | 60/60 | 60/60 |
| Preferred route lost, alternatives accept only the first slot | 1/60 | 1/60 |
| Preferred absent throughout, alternatives available | 180/180 | 180/180 |
| Preferred absent throughout, scarce alternatives | 3/180 | 3/180 |
| Upstream 429s across routers sharing a credential | 2 | 1 |
| Client successes across routers sharing a credential | 1/5 | 1/5 |
| Client successes using an independent credential | 5/5 | 5/5 |

The shared-store check uses two router instances with independent SQLite
connections in one process. A maintenance 429 starts a 120-second hold.
The second router receives work at 30, 60, 90, 119 and 120 seconds. The
newer release avoids the duplicate refusal at 30 seconds. Both serve the
first request at reset. Neither creates additional upstream capacity.

## Remove the most productive provider

Run `pnpm exec tsx scripts/supply-ablation-benchmark.ts` to compare baseline
and adaptive routing. The default four seeds also run in the test suite.
For each supply profile and scenario, count usable replies by route on a
baseline run. Exclude the leader from both policies, reset their state and
replay 100 independent sessions with paired random draws. A depleted pool
costs the caller a simulated second before the next request. The cooldown
scenario includes a 25-second outage across all providers.

The following separate run used 32 additional supply profiles on Node 22.
To reproduce it in Bash, pass the same seeds to each checkout.

```bash
mapfile -t seeds < <(python3 -c 'import random; print(*random.Random(20261226).sample(range(2**32),32), sep="\n")')
pnpm exec tsx scripts/supply-ablation-benchmark.ts "${seeds[@]}"
```

| Simulated pool | Usable/min baseline → v2 | Usable out of 3,200 | Upstream 429s | Successful p90 in ms |
| --- | ---: | ---: | ---: | ---: |
| Healthy, full | 76.82 → 76.82 | 3,200 → 3,200 | 0 → 0 | 1,128 → 1,128 |
| Healthy, leader removed | 71.44 → 71.44 | 3,200 → 3,200 | 0 → 0 | 1,211 → 1,211 |
| Rate pressure, full | 52.25 → 54.70 | 3,200 → 3,200 | 1,887 → 1,416 | 1,756 → 1,705 |
| Rate pressure, leader removed | 41.07 → 41.37 | 2,460 → 2,450 | 1,994 → 1,869 | 1,689 → 1,592 |
| Cooldown, full | 40.93 → 42.24 | 2,457 → 2,456 | 1,534 → 1,198 | 1,756 → 1,701 |
| Cooldown, leader removed | 32.03 → 32.30 | 1,888 → 1,883 | 1,605 → 1,511 | 1,662 → 1,559 |

With the leader removed under pressure, 19 profiles got faster, nine slowed
down and four tied. Total simulated time fell enough to raise throughput even
though ten fewer requests succeeded. Measure both before enabling the policy.
The fixture uses simple text replies and replenishing provider budgets. It
does not model pinned coding conversations or predict live availability.

## Compare a candidate with the previous release

Use a Git checkout containing the pinned usegrunt 0.10.91 commit
(`1b58b5b0fbcaee019141af651cdaefa0a98fd557`), Node 22, Git, tar and
the candidate's installed dependencies. The benchmark extracts the previous
source into a temporary directory and runs the same fixture in both versions.
A missing revision fails the comparison. Update `previousRevision` after
publishing a release.

```bash
# The same two development seeds as CI
pnpm exec tsx scripts/supply-ablation-benchmark.ts --release 17 4127
# Held-out confirmation set, default routing
pnpm exec tsx scripts/supply-ablation-benchmark.ts --release
# Experimental shared deadlines, then the independent-budget control
pnpm exec tsx scripts/supply-ablation-benchmark.ts --coordinated
pnpm exec tsx scripts/supply-ablation-benchmark.ts --coordinated --distinct
# Isolate the effect of waiting with route-specific deadlines
pnpm exec tsx scripts/supply-ablation-benchmark.ts --wait-only
# Shared deadlines and bounded waits, then the independent-budget control
pnpm exec tsx scripts/supply-ablation-benchmark.ts --paced
pnpm exec tsx scripts/supply-ablation-benchmark.ts --paced --distinct
# Same confirmation set, opt-in adaptive routing
pnpm exec tsx scripts/supply-ablation-benchmark.ts --adaptive
```

Each JSON report includes the seeds, removed routes, provider budgets, counts
and elapsed simulated time. Append individual seeds to repeat a trial. Keep
the eight confirmation seeds separate from development. Replace them before
tuning against any published confirmation results.

Each arm sends 100 tasks across two sticky sessions. The synthetic source
returns a native file edit. The client checks the path, applies hidden tests
to the trusted candidate function and carries the tool result into the next
turn. These are repeated offline tests of routing and tool delivery. They do
not estimate a live model's coding ability or wall-clock throughput.

For each seed and scenario the previous router ranks routes by successful
replies. Both versions use the full pool, then lose the leader, the top two
routes, or the entire leader quota bucket in separate runs. Each bucket has
two route names sharing one replenishing budget. Both versions use their
own production quota key derivation and pre-dispatch check. The aliases use
the same synthetic credential, endpoint, installation and model. The
`--distinct` control gives each name a separate credential and budget.
In that control, removing the leader's bucket removes only the leader.

An alias collision counts a 429 after the other name spent that budget.
That can happen before either route has received a deadline. An early retry
counts a dispatch before that route's own Retry-After deadline. A shared
early retry counts a dispatch during a peer's Retry-After window when the
route has no active deadline of its own. Both count even when the upstream
accepts the request. The cooldown scenario closes every bucket for 25
simulated seconds and checks for dispatch suppression and recovery after reset.

The process exits with status 1 when a gate fails. Each scenario and pool
must preserve the total verified count, keep successful p90 latency within
10% and retain at least 99% of verified tasks per elapsed hour. Healthy pools
require throughput parity, zero failures and zero 429s. Any early retry on
a route's own deadline, incorrect edit, dispatch to a parked account or
missing free attestation blocks promotion. Both `--coordinated` and `--paced`
also require zero shared early retries. Adaptive promotion also requires
a positive lower bound
for the relative throughput gain under pressure without the leader, using
the confirmation seeds. The bound is the 2.5th percentile of 2,000 paired
bootstrap samples over seeds. Idle seconds after pool exhaustion count in
both rates.

### Confirmation against 0.10.91

The default candidate matched 0.10.91 in all 12 pools on the eight
confirmation seeds. Each verified 8,629 of 9,600 simulated edits, with zero
retries before a route's own deadline, incorrect edits or billing failures. The same comparison
against the later commit `a1cfc5b2` gave identical totals.

| Under pressure | Verified out of 800, release → adaptive | Verified/hour | 429s | Alias collisions |
| --- | ---: | ---: | ---: | ---: |
| Full | 800 → 800 | 2,877.01 → 2,882.60 | 75 → 68 | 20 → 20 |
| Leader removed | 800 → 800 | 2,872.80 → 2,926.55 | 127 → 50 | 34 → 13 |
| Top two removed | 745 → 745 | 2,712.15 → 2,698.35 | 325 → 263 | 83 → 86 |
| Leader bucket removed | 674 → 674 | 2,266.64 → 2,255.22 | 1,018 → 1,044 | 353 → 381 |

Adaptive routing remains opt-in. The 1.87% gain without the leader had a
lower bound of −0.04%. Removing the whole bucket instead reduced throughput
by 0.50%.

### Shared quota experiment against 0.10.91

`--coordinated` enables `GRUNT_SHARED_QUOTA_ALIASES=1` for the candidate.
The eight confirmation seeds produced 1,278 shared early retries on the
release and zero with coordination. HTTP 429s fell from 2,980 to 1,637 and
alias collisions from 875 to 5. All 96 independent-budget trials matched
the release, including per-route successes, elapsed time and dispatches.

**Coordination failed the release gate.** Verified edits fell from 8,629
to 8,428 of 9,600. Under pressure, removing the top two routes cost five
edits and removing the leader's bucket cost 73. The four cooldown pools
lost another 123 in total. Suppressing a redundant dispatch saves time,
but a fixed number of tasks can then finish before the next refill. With
the leader's bucket removed under pressure, the rate rose from 2,266.64
to 2,377.57 verified edits per simulated hour while the count fell from
674 to 601. The experiment remains opt-in.

### Bounded quota waits

`--paced` models both `GRUNT_SHARED_QUOTA_ALIASES=1` and `GRUNT_QUOTA_WAIT=1`.
Both switches default off. `--wait-only` models `GRUNT_QUOTA_WAIT=1`
alone, with each route keeping its own deadline. This comparison isolates
waiting. It uses the default release gates and cannot establish that
aliases honor a common deadline. The automatic weighted pool can wait once
for at most two seconds when exhausted, if an unattempted route has a
known quota reset within the remaining recovery budget. Prior failures
must be safe to replay and carry a scoped HTTP 429. Explicit requests
and fallback chains bypass this wait. Cancellation interrupts the wait.
The router rechecks eligibility after waking.

The fixture advances its clock by the requested delay. Successful p90
includes waits on those requests. Elapsed time includes all accepted and
rejected attempts, waits and one second of caller backoff after each
exhausted request. `requestsWith429` counts affected client requests and
`http429` counts responses across attempts. `noDispatch` counts exhausted
requests that never reached an upstream. `blockedDispatches` counts final
capacity checks that prevented a send. Routes skipped earlier during
selection do not reach that check.

**Pacing failed the shared-budget gates.** Counts below compare 0.10.91
with pacing on shared budgets. The current default matched the release
on every paired trial. Development used 4,800 requests and each other
set used 9,600. Rates pool all simulated elapsed time.

| Seeds | Verified | Verified/hour | 429 responses | Requests with 429 | Shared early retries | Waits | Wait seconds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Development | 4,372 → 4,470 | 2,797.65 → 2,800.64 | 1,915 → 1,213 | 1,233 → 1,154 | 828 → 0 | 235 | 306.200 |
| Original confirmation | 8,629 → 8,747 | 2,846.85 → 2,859.89 | 2,980 → 1,909 | 1,890 → 1,805 | 1,278 → 0 | 312 | 490.301 |
| Fresh confirmation | 8,882 → 8,937 | 2,786.85 → 2,827.66 | 3,284 → 2,229 | 2,111 → 2,108 | 1,311 → 0 | 393 | 351.278 |

On the original confirmation set, removing the top two under pressure
reduced throughput by 1.20%. Removing the leader's bucket raised p90
from 1,854 to 2,681 ms under pressure and from 1,827 to 2,649 ms during
cooldown. On fresh seeds the full pool lost two verified edits during
cooldown (637 to 635). Removing the bucket raised cooldown p90 from
1,850 to 2,047 ms. The independent-budget control passed on all three
sets. Pacing can still change its results by waiting for a route's own
reset. On the original set that recovered 84 edits and added 78 HTTP 429s.

Waiting alone also failed on shared budgets. On the original set,
`--wait-only` verified 8,838 edits but reduced the rate to 2,813.59/hour
and raised early shared retries to 1,693. On fresh seeds it verified
8,989 edits at 2,780.91/hour with 1,470 early shared retries. Removing
the leader's bucket raised fresh p90 to 2,147 ms under both pressure
and cooldown. Neither experiment qualifies for default routing.

To repeat the fresh comparison, use these seeds with each mode, with
and without `--distinct`. Reserve a new set for any further tuning.

```bash
pnpm exec tsx scripts/supply-ablation-benchmark.ts --paced \
  633971343 1144638009 3097514943 2944479802 1925861816 466249848 3714033083 1086171980
```

## Local observations

Use the private diagnostics database and the exact runtime build digest.
Supply Unix milliseconds for the Python window and ISO timestamps for the
shadow coverage check. Both use an exclusive end.

```sh
python3 scripts/provider_metrics.py --database "$DB" --build "$BUILD" \
  --since "$START_MS" --until "$END_MS" --adventure --capacity-window-minutes 10
pnpm exec tsx scripts/shadow-routing-benchmark.ts "$DB" "$VERSION" "$START_ISO" "$END_ISO"
```

The Python filter requires a retained Claude Code client start on the messages
endpoint inside the window. Omit `--adventure` to include other clients and
separate maintenance activity. Recovery is the first successful attempt that
started after the latest exhaustion signal for a provider. Different models
and accounts may be pooled. An unresolved episode remains open. Missing
events and silence cannot establish provider uptime.

The optional capacity report trains a median estimate on the first half of
complete windows and checks it against later traffic. Each active window
includes all its elapsed minutes. Empty windows are counted separately.
Look at the number of observations, the held-out error, and the difference
between pinned, weighted and fallback selections before trusting an estimate.
Token rates require complete usage. A reply containing a tool call provides
no guarantee that the arguments were usable or the task succeeded.

Pass `--routing-database /path/to/routing-history.db` to include separate
one-minute usage totals grouped by known quota scope. This store spans
clients and builds. Its scopes cannot be joined to individual requests.
Current diagnostic events lack quota keys, so an unknown scope cannot
establish that two models have independent allowances. Neither the scope
keys nor identifiers for individual requests appear in the report.

The shadow check requires a single retained client build for the selected
version. It estimates opportunities from retained competing routes and prior
deliveries. Exact scopes and histories may be missing. The separate simulation
uses matched draws, equal history lengths and synthetic quota pressure.
Changed decisions alone provide no evidence that the alternate provider would
have succeeded. Neither check enables adaptive routing on a running daemon.
