# Matched provider pilot

Run the offline smoke test with Node 22+, Linux, bubblewrap and prlimit.

```sh
node scripts/matched-provider-benchmark.mjs --fixture > benchmark-fixture.json
pnpm exec vitest run src/local/matched-provider-benchmark.test.ts src/local/qualify-tool-route.test.ts
```

The command accepts only `--fixture`. It uses synthetic SSE replies with fixed edits, synthetic usage and no network. All 150 trials run the actual coding-v1 visible and hidden checks on fresh workspaces. The seed fixes the order. Times vary with local sandbox performance. **This provides no estimate of provider performance, cost or live router overhead.**

## Pilot design

Each of three windows contains ten matched tasks. The pilot repeats the three coding-v1 scenarios ten times each across windows. They cover a single-file fix, a multi-file rate limiter and a graph scheduler with multiple tool calls. The pilot measures repeated runs on three problems. Generalization to unfamiliar repositories requires additional tasks.

One trial runs at a time. Each task gets a shuffled order of four units. One unit pairs direct DeepSeek with Grunt pinned to the same endpoint, model, account and service tier. These two arms alternate which goes first. The other units are OpenRouter pinned to one upstream with fallback disabled, Grunt automatic, and Grunt automatic with the leader (IFM) disabled. The two automatic arms may select different models. Only the pinned pair can estimate the elapsed-time effect of routing under matched conditions. If the pairing is unavailable, report router overhead as unknown. A subscription requires a separate study with a supported equivalent interface.

## Authorized runs

The library has no default live transport. Use an independently authorized driver outside this repository. Require a reviewed budget and a hard reservation for every potentially billed request including retries, allowing for the maximum context and output. Check holds before sending. Keep all keys in the driver. Never log request bodies, raw errors or responses.

```js
import { runWindow, summarize } from './scripts/matched-provider-benchmark.mjs';

// Run once per distinct scheduled window, numbered from zero.
const run = await runWindow(config, windowIndex, transport);
// Collect the resulting sanitized window records in chronological order.
const report = summarize(windows);
```

Keep one predeclared configuration for the whole run.

- Use a nonzero unsigned 32-bit `seed` and `windows` (default 3). Specify the reviewed model `build`, a `settingsId` for the common settings and a `pricingId` for the rate card. Use nonsecret identifiers only.
- Set `directModel` and `routerModel` to selectors for the same build. The optional `directResponseModel` and `routerResponseModel` specify exact served IDs if they differ from selectors. The Grunt pin must attest the direct served ID. Supply OpenRouter's `upstream` routing slug and exact `routerProvider` response value.
- Supply the isolated Grunt `pinnedSource`, its installed `adapter` SHA-256 and the exact excluded source ID in `leader`. Configure `ports.pinned`, `ports.auto`, and `ports.excluded` as separate isolated loopback daemons with separate state. The default daemon port is rejected. Disable the leader and all aliases at configuration time on the excluded daemon. Response headers alone cannot rule out invisible internal attempts.
- Set `isolated`, `leaderDisabled`, `sameEndpointAccountTier`, `matchingBuild` and `matchedSettings` to true only after independent verification. Match context, reasoning, output limit, concurrency, cache policy and initial session state. The harness checks reported identities and the pin's adapter digest. It relies on the operator for provider-side settings, account, tier, cache, real window separation and build equivalence. If these cannot be established, leave the comparison open.

The driver implements two required methods. Both receive metadata with `arm`, `window`, task `index`, and zero-based request number `attempt` within the trial.

- `reserve(meta, signal)` must return true only after holds and budget checks succeed and the full upper bound for that request is reserved. Include daemon-internal attempts in the cap. Refusal aborts the run.
- `send(meta, url, init)` returns a Fetch Response. Honor the abort signal and redirect policy. Authenticate only the intended endpoint. Preserve the supplied user conversation, native tools and provider pin. Never reroute. Use independently verified matching native reasoning settings.

Optional `checkpoint(block)` receives completed matched blocks. `onHold(partialBlock)` receives partial results when a 429 stops the window. Keep incomplete runs and holds in the evidence record. Do not retry through a hold or discard failed windows to improve a result. Only complete matched windows enter the paired summary.

## Reading the report

Verified tasks per elapsed hour includes failures, retries, waits and checks within each trial. The denominator excludes time spent running other arms and gaps between windows. Completion is the fraction passing both visible and hidden checks. The common request timeout is 120 seconds with up to two attempts per turn, up to 30 seconds of retry wait per retry and 8192 output tokens. A new 429 stops the run. Counts describe client-visible attempts. Record any hidden daemon retries separately.

Timing starts at trial entry. TTFT uses the first content, reasoning or tool delta. Useful tool time requires an accepted operation. Passing time includes the final reply and hidden verification. Percentiles use observed values only and show sample counts. The streaming speed estimate counts completion tokens after the first over first-to-last delta time for measurable streams. Missing usage on any attempt leaves the corresponding input or cost total unknown. Use cost only when the reported field is confirmed in USD.

Paired estimates subtract direct DeepSeek from each arm. The 95% percentile intervals use 2,000 bootstrap draws resampling windows, then whole matched task blocks within each sampled window. With only three windows and repeated problems, these intervals are exploratory. Expand the predeclared run with additional independent windows if the interval cannot distinguish the proposed gap.
