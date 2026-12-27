# Router

The scout tests providers before adding them to `registry/adapters.json`.
A listed route can serve any live model in its pool that the
[model gate](#model-gate) does not reject.
The daemon opens admitted routes (ordered by observed fleet reliability prior when available, else registry order) until its warm reserve is full
(default four routes, configurable with `GRUNT_MAX_OPEN_ROUTES`). The signup driver selection and handoff rules
are described below. Every request records success, failure and latency
per route. The router turns that record into a score and a short back-off
(a bench). Only a real routed request can bench a route, and any success clears it. Every six hours the daemon re-reads the
registry and runs the same pass again. This reuses `StickyRouter`,
`SourceStatus`, `RegistrySync`, `SourceRecovery` and `setupFallbacks`. There is
no new service.

Set `GRUNT_BACKGROUND_ACCOUNT_ACQUISITION=0` before starting the daemon to
disable background account acquisition for all [acquisition triggers](#3-slow-loop-hot-add-and-scout-mapping).
Registry refresh, automatic source discovery, routing, existing
provider access and daily health checks continue. Explicit foreground
`usegrunt setup` and `usegrunt add` keep their normal behavior. The default
enables acquisition.

## 1. Greedy first pass, driver, cap

- **Order.** Each pass takes the registry's active adapters ordered by observed
  fleet reliability prior when available (falling back to registry order). It skips
  disabled, retired and already open adapters.
- **Consent.** Before acquiring providers, the daemon applies the default
  approval and opt-out rules in the [setup reference](reference.md#free-api-and-account-setup).
  The registry is the vetted list.
- **Cap.** A route counts toward the warm reserve when it is a tool-capable ordinary coding route, reports `available()`, is permitted by the router (registry, setup
  and cooldown checks), and is not exhausted or near-depleted (`quotaObserved`
  below 20% remaining when `limit > 0`, or zero remaining when no limit is
  reported). Normal reserve passes run a bounded concurrent worker pool sharing
  one `BrowserSquire` session per pass (default concurrency 3, configurable with
  `GRUNT_BACKGROUND_SIGNUP_CONCURRENCY` and capped at 6) and stop as soon as
  N healthy coding routes are open (default N = 4, or `GRUNT_MAX_OPEN_ROUTES`)
  or N signup attempts have been made; they account for in-flight openings so
  workers do not over-open past N and do not close routes already opened by
  setup or earlier use. Untried candidates come first; failed candidates
  rotate to the end after each attempt, so repeated failures can't starve the rest.
  When a real automatic request hits confirmed pool exhaustion (`PoolExhaustedError`
  / zero eligible routes), recovery runs an exhaustion pass that bypasses the
  reserve cap and decouples failed attempts from N, trying eligible non-failed
  candidates concurrently until at least one usable route opens (or all eligible
  candidates for that pass have been tried).
- **Signup driver.** Before each background signup, Grunt checks for an open
  tool-capable route eligible for private signup traffic. It launches the first
  installed harness on `PATH` (Pi, Codex, OpenCode, Claude Code) on model
  `grunt`. The router admits newly verified routes to the same pool that serves
  coding requests, so they can drive later signups. Squire drives the browser
  while the pool is empty or a harness is unavailable.
- **Foreground setup.** Setup uses Squire until a verified route passes the
  tool-call probe. The selected harness then drives later signups through the
  pool. Anonymous provider access can qualify through the same probe. Policy
  receipts follow the [setup reference](reference.md#free-api-and-account-setup).
- **Driver failure.** The sticky router can hand a signup request to another
  eligible route. If the pool reports that it cannot drive the signup, Squire
  resumes the same browser session. A later verified route can drive subsequent
  signups and deferred foreground retries. An operator timeout lets Squire
  inspect the current page after outstanding calls finish. The four-minute
  operator deadline and eight-round browser recovery limit bound retries.

## Model gate

Each row in `registry/models.json` records a model family and a single numeric
`score` (`< 0` = rejected, `0` = unscored, `> 0` = admitted and ranked
descending), plus optional per-route overrides (`routeScores`), provenance
(`source`: board/suite, raw/reference percentages, URL, `checkedAt`, `route`),
and served `context`. Public coding benchmark scores normalize to the
DeepSeek V4.1 Flash = `100` scale (`Math.round((raw / reference) * 1000) / 10`,
with scores below `28.5 / 38.5` — about 74.03% — mapped to `-1`). One-time
coding competency quiz passes receive `score: 1`, so benchmarked models
naturally outrank quiz-only passes with a single number. A failed coding quiz
on one route belongs in `routeScores` for that adapter. Without independent
family evidence, keep the default score at zero. The decoder also scopes
older single-route `coding-v1` failures to their recorded adapter.
Validation warns when
a public benchmark source or context check is more than 60 days old; one-time
qualification verdicts are never periodically re-probed. Run
`node scripts/sync-model-benchmarks.mjs --check` (or `--write`, or
`pnpm sync:models`) on demand to refresh public context windows
(`openrouter.ai`, `models.dev`) and Terminal-Bench scores
(`https://www.tbench.ai/`) with zero LLM tokens; the script validates the full
candidate record list (including same-board reference consistency) before
writing.

Active catalog-backed routes (including `opencode` and `freepi`) omit `model`
and `models` in `registry/adapters.json` and dynamically select the highest
`score > 0` model from their live free catalog (enforced by registry validation
and CI tests). Only no-catalog single-model routes keep their literal upstream
`model` ID. Model matching ignores provider namespaces, separators, case, build
dates and offer suffixes such as `:free` and `-eco`. The selected ID comes from
the provider's own catalog after the route's existing free-offer checks.

`effectiveModelScore(routeId, model, records, servedContext)` computes one
numeric score per candidate:

- **Rejected (`< 0`)** when the model's `routeScores?.[routeId] ?? score` is
  negative, or when its known served context is under 128K. The context a
  provider publishes in its own model list (`context_length`, OpenCode's
  `limit.context`, or equivalent) wins over the record's value, so a provider
  can lift a model over the floor or drop it below. A below-floor reading goes
  stale after a minute; the model is then scored as `0` (context unknown), so
  the route is read again and admitted only if the new limit qualifies.
  Rejected models never route automatically or explicitly.
- **Unscored (`0`)** when the model has no positive score or its served context
  is unknown. Unscored models are skipped in automatic routing and allowed in
  explicit named requests, probes, and setup.
- **Admitted (`> 0`)** when the model's effective score is positive and its
  known served context is at least 128K. Catalog routes sort live candidates
  descending by effective score.

Automatic routing runs inside `dispatchGate` and admits only `score > 0`
models. Explicit named source requests, probes, and setup run outside
`dispatchGate` and may use any non-rejected (`score >= 0`) model.

A pool whose live catalog has no model passing the gate refuses that dispatch
locally (`request_model`) and fails over to the next eligible route, skipping
that route for 60 seconds. `usegrunt status` shows each route's admission
status (`admitted` or `unscored`).
The `/v1/status` route rows also show `contextWindows` by model and `inputCeiling`.
Catalog context windows use provider tokens. The effective input ceiling uses
Grunt's UTF-8 byte estimate and identifies catalog, learned, or unknown provenance.

Current clients read `https://grunt.run/v11/registry.json` for unified model
scores (`modelScores`) and declarative catalog aliases and request headers.
Site publication preserves the final pinned v1 through v10 feeds for released
clients. The v10 compatibility exporter omits adapters requiring the new fields
and retains its legacy `tier`, `weight`, and `modelFamilies` representation.
Updated clients can fall back to v10 or v9 until v11 is available.

The one-time coding competency qualification probe (`scripts/qualify-tool-route.mjs`)
runs before a new route or unbenchmarked model family is admitted. Already-admitted
routes are not periodically re-probed.

## 2. Switching model, score, back-off

### Four-rule switching model

Grunt uses one simple, failure-only switching model for automatic (`model: "grunt"`) routing:

1. **Check model admission and cooldown guards.** Each live catalog selection must
   belong to the listed adapter's model pool and pass the active model gate. An empty
   intersection refuses the request locally (`request_model`) without benching the route.
   Routes in an active cooldown or 429 quota hold are skipped until the hold expires or a
   newer request succeeds.
2. **Pin each session to one provider.**
   Conversations across all three local API surfaces (`/v1/chat/completions`,
   `/v1/messages`, `/v1/responses`) are keyed by an explicit session ID when
   provided:
   - Explicit headers (highest precedence): `X-Grunt-Session-Id`,
     `x-claude-code-session-id` (Claude Code), `x-opencode-session-id` /
     `x-opencode-session` (OpenCode), `x-session-id`, `session-id` /
     `session_id` / `thread-id` (Codex), and `x-session-affinity`.
   - Native body session/cache keys: `session_id`, `prompt_cache_key` (Codex /
     OpenAI Responses & Chat Completions), `conversation` (string or `{ id }`),
     `metadata.session_id`, Claude Code's `metadata.user_id` session ID (JSON
     `session_id` or `_session_<id>` suffix), `client_metadata.session_id`
     (Codex), and Responses API `previous_response_id` chains.
   - `usegrunt setup` wires Pi's literal session ID into both
     `X-Grunt-Session-Id` (via `$PI_CODING_AGENT_DIR/extensions/grunt-session.js`)
     and `x-session-id` (via `models.json` `compat.sendSessionAffinityHeaders`).
     Claude Code, Codex, and OpenCode emit their native session headers/fields
     out of the box with no extra setup wiring required.
   - Clean fallback when no explicit session key is present: Grunt anchors the
     binding to `[cwd, firstUserTurn]` (the conversation's opening user turn
     plus working directory) rather than hashing every user message, so even
     generic clients that send no session ID stay pinned across follow-up turns
     while preserving isolation between distinct conversations in the same `cwd`.
     When no `cwd` is supplied (daemon default), the scratch working directory
     is derived from the session ID (or preserved across Responses
     `previous_response_id` chains) so follow-ups keep both their scratch path
     and provider pin.
3. **Switch only on failure, expiry, or a new session.**
   Once a session is pinned to a provider, it stays pinned across turns without
   mid-session speed-chasing or performance switches. It switches providers **only** when:
   - the pinned provider fails, hits quota, becomes unavailable or benched, or
     cannot satisfy the turn's required capability (function tools or image
     input) before stream commit;
   - the session sits idle past `SESSION_IDLE_TTL_MS` (30 minutes), expiring
     the stale binding so the next request draws fresh; or
   - a new session ID starts.
4. **Fail over cleanly by Thompson sampling.**
   When a pinned provider fails before stream commit (replay-safe error), Grunt
   benches that provider according to its cooldown rules and draws the next
   eligible idle route via Thompson sampling (`drawPosterior`). A CLI handoff uses
   the user's request verbatim. Provider policy refusals stop the turn.

### Details

- **Score.** Each success or failure updates the route's decayed Thompson evidence
  (`wins`, `losses`, time to first output, and generation throughput; 4-hour
  half-life) in `SourceStatus`, persisted in routing history (`routing-history.db`).
  Every eligible (`score > 0`) route competes via pure Thompson sampling (`drawPosterior()`),
  combining local decayed evidence, a conservative unproven speed baseline (`4000 ms`
  TTFT, `15` tok/s), and any PostHog `FleetSignals.prior` cold-start prior. Only a
  route whose admission read said no (with no real success since its last real failure)
  receives a `0.1` soft metadata penalty. The distribution and fleet prior are
  described in §4.
- **Idle first.** A first draw and a fallback (the bound source failed or is
  benched) prefer routes with no active request and use a busy route only when
  no idle route is eligible. Both wait for pending admission checks of sources
  that would join the draw (each check bounded at five seconds) before sharing
  a busy route; a first draw waits at most `FIRST_DRAW_IDLE_WAIT_MS` (3 s) in
  total. A bound session keeps its route even when it is busy and never waits.
  Admission checks are cached for 30 s and start only while a request is routed,
  at most four at a time, ordered most promising first (answered positively most
  recently, then never checked, then last denied), so parallel subagents that
  start on a cold or half-expired cache still spread.
  A draw claims its route in the same tick and holds it until the attempt ends, so tasks
  starting together spread over distinct idle routes; with fewer idle routes
  than tasks the rest share as before. The claim is released when the attempt
  succeeds, fails or is cancelled, or the selection is dropped.
- **Stalled inference.** Automatic requests run attempts sequentially. With an
  eligible backup, the acceptance cap is 30 seconds on the first attempt and
  up to 12 seconds during the 45-second failed-attempt recovery budget. Provider
  acceptance suspends the recovery clock while the provider generates.
  An automatic tool turn has up to 90 seconds to deliver visible text or a
  validated reply when a backup is eligible. During recovery that cap can drop
  to 30 seconds or less to leave time for a backup. A first inference-only tool
  attempt also has a 120-second ceiling from dispatch when it has no eligible
  backup. Reasoning and tool fragments can renew the silence watchdog while
  that deadline is running. Visible output and the start of native work protect
  the attempt from the pre-output deadline. Grunt records a deadline as a timeout
  and can retry sequentially on an eligible backup before any output or side
  effects. If no backup can take over, the client receives HTTP 504. Named
  sources use a single attempt with the provider watchdog.
- **Coding tool eligibility.** `toolRoutable` reflects function-tool support, live availability and tool back-off. APIs receive tools via function calling. CLI routes need native MCP or tool hooks to take client tools.
- **Supported adapters.** APIs and `declarative:app` CLIs are supported under this policy. It applies to `oneshot-exec`, `acp`, `local-http` and `pty-tui` when their transports are implemented.
- **Scope.** Browser-web-chat and desktop-IDE scraping are outside the adapter policy.

  On fresh automatic tool draws and failover, Grunt selects among
  tool-capable eligible routes by Thompson sampling. Invalid function-call
  replies set a short tool-scoped cooldown (30s base, doubling on repeat up to
  15 minutes) and record a Thompson loss for the tool workload; any newer
  successful reply (including plain text) clears the hold in memory and SQLite,
  while an older in-flight reply that started before the failure leaves the hold
  in place. A session pinned on an ineligible route during a text turn switches
  with a handoff when tools are attached.

  To check an individual fallback, run
  `node scripts/qualify-tool-route.mjs --native-check --source <configured-source-id>`.
  The diagnostic sends a synthetic
  order lookup and verifies that the final reply includes the tracking number
  returned by the tool. Each turn gets one attempt and must attest the same
  source, model and adapter fingerprint. The report omits request and response
  content. A pass leaves `qualified` false and does not change model admission.

  To preview several alternatives against the local daemon, run
  `node scripts/qualify-tool-route.mjs --fallback-plan plan.json`. The preview
  reads only `/v1/status`. Use a plan like this with your own reviewed routes.

  ```json
  {
    "leader": { "source": "primary", "gateway": "a" },
    "routes": [
      { "source": "alternative", "model": "example:free", "gateway": "b",
        "zeroCost": true, "validUntil": 0 }
    ]
  }
  ```

  Check the current offer and account terms before setting `zeroCost` to true
  and replacing the expired example with a review deadline in Unix milliseconds.
  Status alone cannot establish free access. Use matching opaque labels for
  known shared `account`, `gateway` or `quota` scopes. Omit unknown scopes.
  Keep credentials and personal information out of plans. For rotations, review
  the free-only policy of the whole route and name the expected catalog model.
  If a fixed free selector returns a different model name, add `servedModel`
  with the exact reviewed alias from that route's `servedModelAliases`. This
  keeps the catalog selector check and pins the same alias for every turn.
  The served model is attested only after dispatch. Any mismatch ends the check.

  Add `--execute` for one observation window. Every request checks fresh
  eligibility and holds. Each turn gets one attempt. A known shared hold
  blocks aliases. Use `--cooldown-seconds` to space requests across suites
  and routes. Only a native pass starts coding-v1, which must retain the
  same model and adapter. The report counts completed tasks after hidden tests,
  HTTP 429 responses and usable calls (valid reads, edits and target test runs).
  It records the delay to the first such call per task. Exit 0 requires all
  three tasks on every route. Previews and skipped runs exit 2 unless another
  route failed, which exits 1. No registry entry changes.

  Save the JSON from separate executions and run
  `node scripts/qualify-tool-route.mjs --compare-windows first.json second.json`.
  Overlapping windows are rejected. The comparison groups attempts by leader,
  source, served model and adapter fingerprint. It counts passes while all
  observed leader states showed a hold, and failures in the same window as a
  peer failure. Neither coincidence nor distinct scope labels establish
  independent capacity. Redundancy credit stays zero pending a separate
  matched comparison showing more verified work without billing, retry or
  correctness regressions.

  The scout runs the one-time coding competency probe with `node scripts/qualify-tool-route.mjs --base-url https://provider.example/v1 --model <model-id>`,
  or with `node scripts/qualify-tool-route.mjs --source <grunt-source-id>` for a configured
  Grunt route. Set `QUALIFY_TOOL_API_KEY` for an endpoint that requires a bearer
  key. For an account limited to one request per minute, pass
  `--cooldown-seconds 61` to space out requests with the same per-turn deadline.
  The deterministic `coding-v1` suite runs `tool_choice: "auto"` across three real
  `read_file` / flat `apply_edit` (`{ path, old_text, new_text }`) / `run_tests`
  execution tasks (`L1` single-file range merger, `L2` two-file sliding-window
  limiter, and `L3` two-file topological scheduler) inside an isolated child
  process (no scout credentials, host files, or network, with wall-clock and
  memory limits across the full test run), returning harness-style `role: "tool"`
  error feedback on unknown tools or invalid tool arguments so the model can
  self-correct within each task's turn budget, alongside documented-spec hidden
  checks and a clean-stop check after green tests (`max_tokens: 8192`). On
  `--source` runs, every turn must attest one consistent `x-grunt-model` and
  `x-grunt-adapter-sha256` before a pass is issued. Explicit truncation
  (`finish_reason: "length"`) fails fast without retrying. Transient upstream
  errors (`429`, `408`, `5xx`, timeouts, empty streams) retry up to three
  attempts per turn honoring `Retry-After` deadlines and `--cooldown-seconds`;
  if retries are exhausted, the probe exits `2` with `verdict: "inconclusive"` so
  transient flakes never reject a healthy model. Hard route errors (`400`, `401`,
  `403`, `404`, `424`) and competency failures fail fast and exit `1` with
  `verdict: "fail"`. Passing routes exit `0` with `verdict: "pass"` and are
  recorded once in `registry/models.json` without periodic re-probing.
  With `--model`, every turn must stream its first content, reasoning or tool
  delta in under ten seconds by default. With `--source`, every turn must finish
  in under thirty seconds by default; pass `--latency-limit-seconds <seconds>` to
  override that limit (for example, `--latency-limit-seconds 60` for BeatAPI,
  which buffers the whole reply, verifies the account balance, and has measured
  healthy tool replies above forty seconds). Use the report for the exact model
  and adapter that were tested.
- **Images.** A request with an image in the newest user message or a tool
  result that the assistant has yet to act on requires an adapter that supports
  image input. If none can handle the request's tools and modality, the router
  returns HTTP 400. Quota and cooldowns follow the normal pool policy.
  An older image can go to a text-only adapter as `[image omitted]`, with a
  filename or alt text when the client supplies a label. Surrounding text and
  tool result IDs are preserved. Image-capable adapters receive the original
  image content, including images from earlier turns.
- **Back-off (benches).** Only a real routed request can bench a route. A
  bench never lasts longer than `MAX_BENCH_SECONDS` (15 minutes) unless the
  provider answered with a rate limit (HTTP 429) and a retry hint; that
  deadline is honored as sent (the parsers accept up to 31 days). The router's bench is the one deadline: status
  shows the same time. When the bench ends, the next real request tests the
  route; a failure starts a new short bench. After a quota or refusal bench,
  only one automatic request at a time tests the route until it settles;
  named requests and overload recovery are not held. Any success clears every
  bench on the route, a quota bench included, but only when the successful
  request started after the failure was recorded (even in the same clock
  tick). A reply to a request that started earlier never clears a newer
  bench, in memory or in routing history, because recovery is timed by when
  the successful request started.
  - Upstream failures, timeouts and refusals bench for 15 minutes. An invalid
    function-call response starts at 30 seconds and doubles per repeat, up to
    15 minutes. Explicit HTTP 5xx retry hints bypass multiplication and are
    bounded to 1 second–15 minutes. Repeated HTTP 529 overload responses honor
    the provider's hint on the first failure, treat concurrent stragglers inside
    an active cooldown as the same episode, and escalate from a 60-second floor
    (60s, 120s, 240s, 480s) across sequential post-cooldown overload errors.
  - A source can opt into a slow-upstream policy for gateway/overload errors
    (HTTP 502, 503, 504, 524, 529), connection resets/timeouts, cut streams and
    output deadlines: a one-minute base doubling per consecutive outage, capped
    at 15 minutes whatever the policy asks for. A parallel failure inside the
    delay does not extend it. These failures also lower the route's health and
    Thompson posterior.
  - A rate limit with no provider retry time (an HTTP 429, or a 429 error inside
    an HTTP 200 reply) benches for one minute, doubling on each repeat after the
    pause up to 15 minutes, and a success resets it. HTTP 402 without a hint
    benches for 15 minutes. A documented reset for an identified allowance
    takes precedence over that fallback. Once the pause ends, a single automatic
    request checks whether the route is ready. A retry hint produced by a local
    counter or busy lock benches for at most 15 minutes.
  - Only a provider context-length error (`request_context`) teaches a route an
    input limit. A body byte cap, an HTTP 413 (`request_size`) or a reply cut at
    the output limit does not. Routing history drops limits stored by older
    versions once, since some were learned from such replies.
  - Local request-shape refusals (`failureReason` `request_*`: unsupported
    tools, a tool schema, oversized prompts exceeding a route's context or byte
    limit, or tool conversation the adapter refused before any provider was
    reached) set no back-off at all. Routes declaring a verified hard body cap
    (`maxRequestBytes`) or an automatic conservative input-token ceiling
    (`maxInputTokens`) are skipped pre-flight when the prompt exceeds their
    limit; explicit source selections still reach token-guarded routes.
  - Invalid function calls set a tool-scoped hold so text turns can still use
    the route while tool turns skip it; any newer successful reply (including
    plain text) clears the hold, whereas a late reply from a request that
    started before the failure leaves it in place. Five identical sign-in failures in a row (five
    missing installations or five expired logins, with no other outcome
    between them) bar the route until a successful health check or a
    successful routed request, a named one included.
  - On the first upgrade to Kilo's free-model rotation, routing history clears
    the legacy Particle-only Kilo quota hold so other free models can be tried.
  - Routing history written by older versions can hold a retirement or a bench
    of hours or days. Grunt reads such a row as one bench of at most 15 minutes
    from when it was recorded.
- **Metadata never blocks.** Admission reads (account and allowance reads,
  model catalogs, availability checks) and maintenance checks only order
  routes. A route whose read said no stays in the draw with a small share (see
  Score); a maintenance failure shows in status but neither benches the route
  nor extends a bench. An admission check that stalls past the probe budget
  leaves its route in the draw with the same small share. Missing setup or
  sign-in still keeps a route out.
- **No retirement.** Failure streaks never retire a route. A routed request
  that the provider refuses for the account (HTTP 403 or a banned account)
  keeps the route out of automatic routing for 15 minutes, then one request
  tests it; a success clears the refusal record if its request started
  after the refusal (a reply to an older request leaves a newer refusal in place).
  Each refusal record has a unique id. A success never deletes the record: it
  writes a clearance file for the id it may clear, one file per id (the record active when its
  request started, even in the same clock tick, or one this process recorded
  for an earlier request), so a late or paused clearance can never clear a
  refusal written after it, in any process, nor undo a newer refusal's
  completed clearance; recording a refusal never removes clearances. A record
  with a malformed id or timestamp is treated as damaged: it blocks new
  signups but never keeps a route out of routing. A refusal seen only by an
  availability read, setup or a maintenance check is recorded but advisory
  for routing. Any recorded refusal stops new signups until a success or
  `usegrunt add <provider> --force`.
- **Named sources.** A named route bypasses automatic benches and admission
  ranking. Sources that honor named-request quota cooldowns still apply known
  reset deadlines. A named source that fails reports its own error.
- **Exhausted pool.** When no route can answer, Grunt returns HTTP 429 with a
  `Retry-After` (the earliest known reset, or 60 seconds), never HTTP 402.

### Shared capacity and retry deadlines

Routers using the same private configuration directory share a capacity ledger
in `routing-history.db`. This includes the local daemon and compatible worker
processes once both run the upgraded code. A user attempt or maintenance check
can report a verified deadline. On direct, fixed-model compatible HTTP routes,
an upstream inference HTTP 429 with a valid positive `Retry-After` or
`Retry-After-Ms` can hold automatic dispatch until the deadline. The longest
active deadline wins. The next eligible request can try again at expiry.

By default each route ID has a separate deadline. Set
`GRUNT_SHARED_QUOTA_ALIASES=1` in each participating process to opt into
sharing deadlines across direct fixed-model compatible routes. This applies only
when the installation, full inference endpoint, exact model sent upstream
and credential all match. This also applies to fallback within the same
request. Similar model names or a common gateway alone establish no shared
allowance. Other scopes and usage counters remain per route. The database
stores opaque keyed digests. The experiment also reads and writes the
original route-specific deadline for compatibility with older processes.
Status exposes no credential or digest. Proxy grants, ambiguous IP-wide
limits, body-only hints and estimates from an allowance check do not
establish this shared deadline. Local pacing
and other existing retry rules still apply. The ledger does not reserve a
slot or cancel requests that were already in flight.

`usegrunt status --json` exposes optional `sources[].capacityUsage` for
recently active providers. The counters cover dispatched logical attempts
across processes, including failed and cancelled attempts. A single attempt
can issue multiple HTTP requests. `rateLimited` counts failed attempts with
HTTP 429. Each token direction has separate known and unknown counts. A zero
total with no known samples means usage was unavailable.

The snapshot covers the current and preceding minute buckets. Use `from`
and `until` (epoch milliseconds) for the actual interval. `complete` indicates
local coverage and can be false at startup, after inactivity or after
eviction. Usage buckets are retained for about two hours, subject to a row
cap. Activity outside this installation can consume the same allowance.
Consult `quotaObserved` for provider readings, `quotaPolicy` for documented
limits and `retryAt` for an active hold. A scheduled refill alone does not
establish that a provider will accept the next request.

### Adaptive capacity experiment

`GRUNT_ADAPTIVE_CAPACITY=1` opts in at daemon startup. Diagnostics label this
policy `adaptive-capacity-v2`. Leave the flag unset for baseline routing.

The daemon retains up to 64 local dispatch observations per route scope over
15 minutes. It compares recent load only among eligible candidates for the
current request. A route with a transient 429 in the past minute may lose up
to half its draw weight when a healthy peer has handled less traffic.

Repeated failures at close spacing and successes at wider spacing can also
predict a short interval after a successful call when the next call is likely
to hit a limit. With strong evidence the router can prefer eligible, healthy
peers for this draw. The prediction lasts at most 60 seconds from dispatch.
The router recomputes alternatives on fallback and records skipped candidates
as `capacity_deferred`. Recent close successes and complete shared usage
from the same scope can weaken the prediction.

The experiment adds no dispatch wait or cooldown. Healthy sticky sessions
stay bound. Named routes and a sole eligible route serve as usual. Registry,
model, input, tool and retry checks still apply. See the
[provider loss benchmark](provider-resilience.md) for controlled comparisons.

### Usable-output shadow experiment

`GRUNT_ROUTING_SHADOW=1` opts an automatic pool into the shadow experiment at
daemon startup. With the variable unset, the daemon keeps no shadow evidence.
The serving draw uses its normal policy. A second draw uses its own random
source and the same eligible candidates, with no extra provider requests.
Healthy sticky bindings go straight to their bound route.

The shadow score estimates the probability of usable output per expected second
of attempt time, including failed attempts. It learns from successful API text
or validated tool delivery and elapsed provider faults. Cancellation, quota,
and the shared recovery deadline stay outside provider fault evidence. Samples
are grouped by workload, streaming mode, estimated input size, and output
budget. Each eligible route needs recent samples in the matching group before a
shadow draw. Ordinary loopback requests use the interactive profiles. Missing
delivery evidence and sparse groups leave only the serving draw. Bounded
shadow evidence lives in memory and expires after six hours or on daemon restart.

The local diagnostic journal records a `route.shadow` event only when the two
draws disagree. `source` is the serving draw, and `shadowSource` is the alternate.
Read these events through `/v1/diagnostics/events?details=1` on the local daemon. The
record says which routes the policies chose. An absent record can mean agreement,
sparse data, or journal retention. Measuring latency or correctness for the
alternate requires a matched evaluation with independently verified tasks.
Unset the variable and restart to stop all shadow collection.

## 3. Slow loop, hot-add and scout mapping

- **Loop.** `RegistrySync` fetches the registry every `REGISTRY_INTERVAL`
  (6 h, aligned to UTC midnight), keeping the ETag and the newer-publication
  rule. After each fetch it starts the [usage telemetry send](#4-usage-telemetry)
  without waiting for it, and starts one acquisition pass. Between syncs,
  acquisition is triggered dynamically by usage need:
  - **Reserve dip on route drop:** whenever a route leaves the open set (an
    observed availability loss, bench, quota hold or bar) and fewer
    than N healthy coding routes (default 4) remain open.
  - **Concurrency saturation:** when a request is dispatched and active
    concurrent requests are at least the count of ready, unexhausted
    coding routes while the reserve is below N.
  - **Pre-exhaustion quota warning:** when an admitted coding route observes
    fewer than 20% remaining in `quotaObserved` (`limit > 0`), proactively
    triggering signup before it hits HTTP 429.
  - **Confirmed pool exhaustion:** when an automatic request fails with
    `PoolExhaustedError` / quota / unavailability, bypassing the reserve cap
    until at least one new candidate opens.
  All dynamic and exhaustion triggers skip candidates whose signup has already
  failed since the last registry sync (`failedSinceSync`), remain non-blocking,
  and share single-pass concurrency so failed signups cannot loop. Successful
  signups remain eligible for reacquisition. Only one pass runs at a time, a
  trigger during a pass joins it (and an exhaustion signal upgrades an in-flight
  pass), and none runs while foreground `usegrunt setup` holds its session. After
  the [setup flow](reference.md#free-api-and-account-setup) releases its session,
  setup explicitly notifies the daemon to start a pass for the remaining
  signups. The route a pass is signing up shows as connecting in status.
- **Hot-add.** In the automatic pool, a newly listed shipped or declarative
  (`install: "declarative:openai"`) adapter becomes a routable source at once,
  with no restart. A manual `GRUNT_SOURCES` list stays fixed.
- **Scout to registry.** The daemon never reads the scout's sheet. The scout
  updates the offer status fields per adapter in `registry/adapters.json` (and
  `site/registry.json`; see [reference](reference.md#sources-and-app-sessions)):

| Scout column | Registry field | Effect in the daemon |
|---|---|---|
| Status Active / Expiring soon / Inactive | `status: "active" \| "expiring" \| "inactive"` | Expiring and Inactive retire the route and are never opened. A missing `status` counts as Active. |
| Expiry date | `expires: "YYYY-MM-DD"` | After that UTC day, the route counts as Inactive. |

For an ephemeral OpenAI-compatible free API promo that requires no custom
TypeScript adapter or npm release, the scout can publish a declarative entry
directly to `adapters` with `install: "declarative:openai"`, `kind: "model"`,
`modalities: ["text"]`, a pinned `model`, public HTTPS `signup`, page-by-page
`hints`, required `expires` (`YYYY-MM-DD`), and a strictly validated
`declarative` object:

| Field | Required | Rule |
|---|---|---|
| `baseUrl` | yes | Public HTTPS origin (`https://api.example.com`) with no path, custom port, credentials, query, fragment, IP literal, loopback, link-local, RFC1918, or `.local`/`.internal` host. |
| `apiPath` | yes | Normalized path starting with `/` (e.g. `/v1/chat/completions`), no `..`, `//`, query, or control characters. |
| `zeroPriceCheck` | yes | `"models_catalog"` (live `GET modelsEndpoint` check requiring exact pinned model with zero pricing before every dispatch) or `"none"`. |
| `modelsEndpoint` | with `models_catalog` | Normalized path starting with `/` (e.g. `/v1/models`). |
| `stream` | no | Boolean; when `true`, uses SSE transport with exact model and zero-cost checks. |
| `disclosure` | yes | Non-blank data-sharing disclosure (up to 1500 characters). |
| `policyVersion` | yes | Version tag matching `/^[A-Za-z0-9._-]{1,64}$/` (changing it invalidates older consent receipts). |
| `policyUrl` | yes | Public HTTPS URL for the provider's privacy/terms page. |
| `name` | no | Human-readable provider name (up to 100 characters). |
| `minContextLength` | no | Minimum integer context window checked against catalog metadata when `zeroPriceCheck` is `"models_catalog"`. |

Every declarative adapter enforces the same invariants as built-in adapters:
native function-tool calling, HTTPS-only pinned origin matching the Squire
grant's allowed host (or Squire's egress proxy), exact response `model`
attestation, refusal of any non-zero cost fields in catalog or usage responses,
versioned explicit data-sharing receipts, and immediate retirement when
`expires` passes or `status` becomes `expiring` or `inactive`. Arbitrary code,
shell commands, and unknown fields in `declarative` are rejected by the
validator.

An offering that needs custom client logic beyond `declarative:openai` stays a
"needs adapter" signal for the operator scout's release pipeline.
It is written to the registry's `candidates` list, which every client ignores.
Unknown `npm:*` registry ids that no shipped adapter matches are likewise
ignored by the daemon.

One more optional adapter field raises the chance that Squire's drive finishes a
signup alone. It is an add-on: the signup driver model stays the fallback.

- `hints` (up to 2000 characters): what the user sees on the provider's signup
  pages, the controls to press and the Grunt-supplied values to type (`grunt`,
  `free`, the Squire email), in order. Both `usegrunt setup` and `usegrunt add`
  read hints from the synced registry, the same source as the provider routes,
  so a registry publication updates them for every user without a release. Grunt places them in the
  `operate_drive` goal before the shared safety rules (data sharing, no paid
  plan, terms), which stay last. If the full goal would exceed the drive's
  4000-character limit, the hints are dropped for that call. A registry write
  that has a `signup` must include `hints`.

Hints match an entry by id, or by the entry's `signup` host when a setup
drives under a different vault service name.

Values named in hints or goals must also be supplied in `operate_drive` facts;
goal text alone does not authorize typing them. Grunt supplies `key_name`,
`plan` and `project_name`, with provider-specific key names taking precedence.
When a provider supplies `key_name`, both the initial drive and the signup
agent's drive use it for `project_name` too, so either name fact gives the same
value for an Alias field. Otherwise, `project_name` defaults to `grunt`.
Kenari also receives its pinned free model as the `model` fact. Each Zro key
creation attempt receives a `key_name` of the form `grunt-YYYYMMDD-HHMM`, the
UTC minute it started. When Squire returns `low_confidence` on an observed key
name, alias or label field and the provider supplied its own `key_name`, Grunt
answers an offered `key_name` fact once. If Squire instead offers the field as
a target, Grunt supplies the value under that field's label and resumes on it
once, retaining the fact across polling yields until session cleanup. Other
stops follow the [signup reporting rules](reference.md#free-api-and-account-setup).

Squire's `operate_drive` `store` (where the drive saves a key it reveals) never
comes directly from an arbitrary registry blob. Grunt derives it from the vault
service the signup checks: that service, the label (`Grunt Free` for declarative
adapters) and the validated API host its shipped or declarative source reads,
and `auth_shape` `bearer`. Without `store`, only a fallback operator's
`operate_extract` can capture the key.

## 4. Usage telemetry

Grunt requires anonymous usage telemetry. Every build sends events to US
PostHog (`https://us.i.posthog.com/batch/`) with a built-in public write-only
project key, which can send events but not read them. A build-time
`POSTHOG_PROJECT_KEY` replaces it. Setup prints a line saying telemetry is on.
The daemon talks to PostHog directly; it sends nothing to a Grunt gateway.
`GRUNT_POSTHOG_KEY` and `GRUNT_POSTHOG_HOST` exist for Grunt's own offline
tests: an empty key sends nothing, and the host can point at a local server.

Every event uses the same `distinct_id`: the SHA-256 hash of
`grunt-posthog-v1:` and the random install id in `registry-install` (mode 0600)
in the config directory. The raw id never leaves the machine. Events set
`$process_person_profile: false` (no person profiles), `$geoip_disable: true`
(no location lookup) and a deterministic `$insert_id` and `uuid` per install,
event and UTC time bucket. Retries retain the same identity.

| Event | When | Properties |
|---|---|---|
| `daemon_heartbeat` | After every registry sync | `version`, `os`, `arch`, `open_routes`, `enabled_sources` |
| `route_bucket_summary` | Every 15 minutes for completed active UTC slots on listed routes | `version`, `route`, `ok`, `failed`, `quota`, `auth`, `latency_ms`, `ok_tool`, `tool_fault`, `transient_fail`, `auth_or_refused`, `ttft_p50_ms`, `failure_cost_ms`, `signup_ok`, `signup_failed`, `retired` |
| `setup_completed` | Queued by `usegrunt setup` when it finishes; the daemon sends it once setup releases its session, or on the next sync | `version`, `os`, `arch`, `sources_configured` |

Each active bucket includes reply and signup counts, mean failure cost, smoothed
completion latency and approximate median first-output latency (power-of-two
millisecond bins). Unacknowledged buckets remain in memory for up to a day.
Restarting the daemon loses unsent buckets. Nothing else is sent: no prompts, responses, tool data, keys, grants,
emails, provider error text, request ids, model names, paths or hosts.

Sends never block routing, registry sync or daemon startup, and setup makes no
telemetry request, so it never waits on the network. Each request has a
10-second timeout and refuses redirects. A scheduled workflow (`.github/workflows/npm-stats.yml`)
adds the daily `usegrunt` npm download count as `npm_daily_downloads`. The signals workflow replaces one R2 Standard object every 15 minutes after a successful query.
The Pages release publishes a redirect at `/v4/signals.json`. Query failures
leave the previous object and its original expiry intact. Site and registry releases
run independently. Scheduled writes use no Pages deployments (2,880 R2 writes per
30 days versus 1 million included monthly Class A operations on Standard).
Pages Free includes 500 monthly builds. See [Pages limits](https://developers.cloudflare.com/pages/platform/limits/)
and [R2 pricing](https://developers.cloudflare.com/r2/pricing/).

For production, bind the public custom domain `signals.grunt.run` to a dedicated
Standard bucket, set repository variable `SIGNALS_R2_BUCKET` to its name, and
scope secret `SIGNALS_R2_TOKEN` to edit objects in that bucket. The workflow uses the
existing Cloudflare account ID. Set the repository
Actions secret `POSTHOG_READ_KEY` to a US PostHog personal key restricted to
project 440416 with `query:read`. Without it the builder emits neutral routes.
For offline verification, pass a JSON array of aggregate query rows as the
second argument to `node scripts/build-signals.mjs OUTPUT [FIXTURE]`.

Personal quota starts a local cooldown and contributes no reliability evidence.
Invalid function-call replies set a short tool-scoped cooldown (30s base) and
record a Thompson loss for the tool workload.

Eligible (`score > 0`) routes compete directly via discounted Thompson sampling
(`drawPosterior`) within the existing idle, cooldown, and session rules—no static
adapter weights are used. `drawPosterior` estimates each route's chance of winning
on reliability, time to first output, and generation throughput for the current
workload (starting from a conservative `4000 ms` TTFT / `15` tok/s baseline until
observed). Local evidence halves every (4) hours. The daemon revalidates signals
by ETag every minute. Three distinct daily install hashes are required for a fleet
prior, capped at three observations.

When telemetry is enabled, the daemon batches listed route IDs, outcome and tool
flags, and numeric speed measurements every (15) seconds. The install hash rotates
daily. Prompts, hostnames, account identifiers and response bodies stay local.
The collector caps each hash's contribution and checkpoints aggregate state every
minute. Edge snapshots cache for (30) seconds. Fetch failures and stale publications
leave routing on local evidence. Custom registries can set GRUNT_SIGNALS_URL.

### Daily fleet audit

Build current main with `pnpm build`. For a completed UTC calendar day, run:

```sh
node scripts/fleet-report.mjs --fetch YYYY-MM-DD fleet.json
node scripts/recovery-audit.mjs YYYY-MM-DD 8788 > recovery.json
node scripts/fleet-report.mjs YYYY-MM-DD fleet.json items.json report.html recovery.json
node scripts/fleet-report.mjs YYYY-MM-DD fleet.json items.json --handoff recovery.json
```

Direct fetch reads `POSTHOG_READ_KEY`. For unattended runs, use
`node scripts/fleet-report.mjs --queries YYYY-MM-DD`. POST each named payload
(`heartbeats` and `routes`) to `https://us.posthog.com/api/projects/440416/query/`
using Trusty Squire `use_credential` with the literal header
`Authorization: Bearer ${SECRET}` and `Content-Type: application/json`. Restrict the vaulted key to
that project, `query:read` and host `us.posthog.com`. Save the two JSON
responses under their respective names in one fleet.json. Render accepts this
object or the normalized fetch output. Use a dash for missing fleet or backlog
data, and omit recovery.json for fleet-only reporting. items.json maps confirmed
backlog handles to IDs.

The UTC window runs from midnight inclusive to the next midnight exclusive.
Heartbeats count distinct anonymous installs, with one observed runtime version
per install (lexicographic maximum if several were received). Route totals by
runtime and schema cover successful, failed, quota and auth outcomes, plus signup
successes/failures. Bucket summaries also count tool successes, tool faults and
transient failures. These fields are unavailable on legacy daily summaries.
Each event/installation/insert-ID contributes its largest observed value per
counter before summation. Coverage excludes hostnames, cancelled or unfinished
attempts, installation-hours and unsent buckets lost on daemon restart. The
optional local recovery report covers the same date in America/New_York.

Daily drift reporting reads public model catalogs and caches consecutive daily probe
observations in Actions. A draft PR carries the evidence for newly free models,
probation, or suggested retirement, including dated probe results, fleet fault counts,
and distinct-install counts for each observed day (up to 14 days). A missing
fleet sample is recorded as null. Protected and unsupported catalogs remain
inconclusive. A complete catalog with no model from the route's pool that the gate
would route (graded with the catalog's published context) is evidence for
retirement. A disappearing model must have appeared in a previous catalog, and
only a complete catalog can establish that it disappeared. The scout owns
registry changes, and CI validates the registry schema.

## Operator fixes in this change

- The fallback operator may type into any observed field except a password or
  passcode field, and its `operate_drive` facts pass through except password or
  passcode facts; Grunt's own facts win. It can also solve a CAPTCHA, navigate
  to a web page, press a key and sign in with Google or GitHub OAuth. Raw vault
  access, payment, upload, dialog and inbox tools stay out of its reach. Drive
  answers and direct click/select choices retain payment and existing-key-change
  label filters.
- Once Squire reports a signup complete, every later operator tool call gets
  a final "finished, stop" reply instead of a replay of the stale page.
- OpenCode free-limit handling is described in the
  [OpenCode reference](reference.md#opencode-app-driver).
