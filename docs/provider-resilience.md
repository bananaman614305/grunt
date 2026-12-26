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

## Local observations

Use the private diagnostics database and the exact runtime build digest.
Supply Unix milliseconds for the Python window and ISO timestamps for the
shadow coverage check. Both use an exclusive end.

```sh
python3 scripts/provider_metrics.py --database "$DB" --build "$BUILD" \
  --since "$START_MS" --until "$END_MS" --adventure
pnpm exec tsx scripts/shadow-routing-benchmark.ts "$DB" "$VERSION" "$START_ISO" "$END_ISO"
```

The Python filter requires a retained Claude Code client start on the messages
endpoint inside the window. Omit `--adventure` to include other clients and
separate maintenance activity. Recovery is the first successful attempt that
started after the latest exhaustion signal for a provider. Different models
and accounts may be pooled. An unresolved episode remains open. Missing
events and silence cannot establish provider uptime.

The shadow check requires a single retained client build for the selected
version. It estimates opportunities from retained competing routes and prior
deliveries. Exact scopes and histories may be missing. The separate simulation
uses matched draws, equal history lengths and synthetic quota pressure.
Changed decisions alone provide no evidence that the alternate provider would
have succeeded. Neither check enables adaptive routing on a running daemon.
