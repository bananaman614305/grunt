# Router

The scout tests providers before adding them to `registry/adapters.json`.
A listed route can serve any live model in its pool that the
[model gate](#model-gate) does not reject.
The daemon opens admitted routes in weight order until its warm reserve is full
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

- **Order.** Each pass takes the registry's adapters that Grunt ships, sorted
  by `weight`. It skips disabled, retired and already open adapters.
- **Consent.** Before acquiring providers, the daemon applies the default
  approval and opt-out rules in the [setup reference](reference.md#free-api-and-account-setup).
  The registry is the vetted list.
- **Cap.** A route counts toward the warm reserve when it is a tool-capable ordinary coding route, reports `available()`, is permitted by the router (registry, setup
  and cooldown checks), and is not exhausted or near-depleted (`quotaObserved`
  below 20% remaining when `limit > 0`, or zero remaining when no limit is
  reported). Normal reserve passes run signups one at a time and stop as soon as
  N healthy coding routes are open (default N = 4, or `GRUNT_MAX_OPEN_ROUTES`)
  or N signup attempts have been made; they do not close routes already opened
  by setup or earlier use. Untried candidates come first; failed candidates
  rotate to the end after each attempt, so repeated failures can't starve the rest.
  When a real automatic request hits confirmed pool exhaustion (`PoolExhaustedError`
  / zero eligible routes), recovery runs an exhaustion pass that bypasses the
  reserve cap and decouples failed attempts from N, trying eligible non-failed
  candidates until at least one usable route opens (or all eligible candidates
  for that pass have been tried).
- **Driver.** Before each signup, the pass checks for an open tool-capable
  route eligible for the signup request. When a coding harness is installed,
  it hands Squire a fallback operator: the first harness found on `PATH`
  (Pi, Codex, OpenCode, Claude Code), pointed at the local `grunt` model.
  The first route that signs up and is eligible for the private, tool-capable signup request
  can drive the rest. An eligible route already open can drive from the start.
  After the routed driver come the free models that installed harness CLIs
  reach on their own, bypassing the router:
  - OpenCode, with current data-sharing approval and `opencode` on `PATH`, even
    when its route is not open, lists models with `opencode models opencode`.
    It tries the adapter's admitted aliases in registry order when the CLI lists
    them. A failed listing contributes no models. Discovery, probes and signups use private temporary config,
    data and state directories, with inherited `OPENCODE_API_KEY` and config
    overrides cleared. OpenCode executes its own tools rather than returning
    tool calls to another harness.
  - Pi, with `pi` on `PATH`, lists provider/model pairs from its private
    configuration. Each pair must match a currently published adapter and an
    admitted alias. Loopback providers are excluded. Pi copies its models
    file and API-key entries, without their
    extensions, sessions or MCP servers. OAuth entries are not copied, so the
    temporary driver cannot rotate their refresh tokens.
  Without a routed driver or an eligible installed harness CLI, Squire's drive
  runs alone.
  Public-only routes cannot drive private signup traffic.
- **Driver routing.** The routed driver asks for model `grunt` and carries tools.
  The router draws an eligible tool-capable route using its weights and
  observations, then keeps that task bound until a handoff is needed. Newly
  opened routes participate in later task draws.
- **Foreground setup.** With a coding harness selected, setup can use those
  free harness models even if a different harness was chosen. When no operator
  is driving, including after an operator becomes unavailable or setup
  provisions OpenCode successfully, it probes them in the order above and
  drives with the first that answers; the rest follow it. If none answers,
  Squire's drive runs alone. A missing CLI or failed probe can be reconsidered
  at these later checks. OpenCode's models require its current data-sharing
  approval, and `GRUNT_SETUP_NO_ANONYMOUS=1` disables all of them.
  The anonymous operator is replaced as soon as an account route passes the
  tool-call probe. Policy receipts follow the
  [setup reference](reference.md#free-api-and-account-setup).
- **Driver failure.** If the driver's route is benched or retired mid-signup,
  the sticky router hands the same task to the next eligible tool-capable
  route, with the usual handoff prompt. If a driver's model reports an error
  (exhausted quota or a rate limit such as 429 or 402, no available model, a
  provider 5xx or another failed request, including OpenCode's logged stream
  error), an unavailable CLI or a required sign-in, the same signup moves to
  the next candidate in the order above. A driver that made no tool call is
  replaced by a fresh start. Once one has acted, the next continues the same
  Squire browser session and is told not to start over. A driver that hangs
  until its timeout does not switch drivers; the signup continues in the same
  Squire session after outstanding operator calls finish. Operator calls run
  one at a time; the four-minute operator deadline and
  eight-round browser recovery limit still bound retries. Other errors and
  cancellation do not move it either. If no candidate succeeds, that attempt
  fails and driver selection runs again before the next
  signup. Foreground setup tries the remaining free-model drivers on the same
  signup. An unavailable routed driver or exhausted free-model chain instead
  defers the failed signup, switching drivers before subsequent signups and the
  deferred retry pass.

## Model gate

Grunt admits a model by measured quality, not by name. Each row of
`registry/models.json` records one model: its aliases, the owner prefixes it is
published under, a public coding score (Terminal-Bench first, SWE-bench Verified
when the model is not on it), the DeepSeek V4.1 Flash score on the same board,
the context it serves, and the source URL and check date of each number.
Registry validation rejects a score without its source, date or reference, and
warns when a check is more than 60 days old.

A provider spelling matches a record without a new alias when only separators,
case or a `:free`-style tier differ and its owner prefix (if any) is one of the
record's publishers: `deepseek/deepseek-v4.1-flash-free` is DeepSeek V4.1 Flash.
A different build date or revision is a different model, and an unknown owner
prefix matches nothing; both stay on trial until scored. Each model gets one
grade (`src/model-gate.ts`):

- **Rejected** when its score is more than 10 points below DeepSeek V4.1 Flash
  (the registry may not list it), or when the context it serves is under 128K.
  The context a provider publishes in its own model list (`context_length`,
  OpenCode's `limit.context`, or equivalent) wins over the record's value, so a
  provider can lift a model over the floor or drop it below. A below-floor
  reading goes stale after a minute; the model is then graded as if its context
  were unknown (trial), so the route is read again and is admitted only if the
  new limit qualifies.
- **Admitted** when its score is within the margin and its served context is
  known and at least 128K.
- **Trial** otherwise: an unnamed CLI house model, a model on neither board, an
  unverified revision, or one whose context is unknown.

Every automatic dispatch runs in a lane (`src/local/live-admission.ts`). A route
can have models in both lanes. When a dispatch has eligible routes in both
lanes, one roll sends 5% of dispatches to the trial lane, picked evenly among
its routes before health ranking, so a degraded or demoted route still collects
outcomes. The other 95% draw among routes with a full-lane model. A dispatch can
serve only models in its lane. A pool whose live catalog has none refuses that
dispatch locally (`request_model`) without benching the route; the same request
can then use the route's other lane, and the route is not offered the missing
lane for a minute. A route that lists models but has none in
either lane (a catalog miss, or every model below the context floor its
provider now serves) is skipped, so no automatic dispatch runs without a lane.
Hedges and backups are full-lane only. A full-lane session keeps its route, and
stays on full-lane routes if that route misses; a session on a trial route gets the same 5% roll on every turn
and moves to a full-lane route when the roll lands there. Explicit requests
ignore lanes.

Live evidence is kept per route and model, and only outcomes from the last six
hours count. A success is charged to the model the adapter verified (a wire name
such as Perch's `deepseek/deepseek-v4.1-flash` maps to the configured model of
the same record), else the model the provider was last asked for. A failure is
charged only to a model the provider was asked for, and only for a provider
error; a failure before any provider request is charged to none.
Peers are benchmark-admitted models with at least 20 fresh outcomes that are not
themselves demoted; demotion is repeated against the remaining peers until no
further model drops. A trial model is promoted to the full
lane when its success rate is within 5 points of the peers' median, it succeeds
at least 80% of the time, its tool-fault rate is no more than 5 points above the
peers', and its served context is known and at least 128K; it returns to trial
if it falls below. A benchmark-admitted model more than 20 points worse on
either rate drops to the trial lane, which catches a weaker model served under a
good label. Live evidence is kept in memory and starts over when the daemon
restarts. `usegrunt status` shows each route's lanes and the reasons.

Gate-aware clients read `https://grunt.run/v8/registry.json`, which carries the
records and every adapter. The v7 and older feeds go to released clients, which
give every listed model full weight, so they list only the aliases those clients
already had (`RELEASED_ALIASES` in `src/registry.ts`) plus benchmark-admitted
models and their provider spellings, and leave other models, including newly
recorded unscored ones, out of adapter pools.

The registry tool-call check (`scripts/qualify-tool-route.mjs`) still runs before
a route is listed. Grunt runs no synthetic coding tasks.

## 2. Switching model, score, back-off

### Four-rule switching model

Grunt uses one simple, failure-only switching model for automatic (`model: "grunt"`) routing:

1. **Check admission and runtime health.** Each live catalog selection must belong
   to the listed adapter's model pool and pass the model gate. An empty
   intersection refuses the request before inference. The router prefers healthy
   routes; a degraded route keeps a small share of traffic.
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
3. **Switch only on failure, recovery from degradation, expiry, or a new session.**
   Once a session is pinned to a healthy primary provider, it stays pinned
   across turns without mid-session speed-chasing or performance switches. It
   switches providers **only** when:
   - the pinned provider fails, hits quota, becomes unavailable or benched, or
     cannot satisfy the turn's required capability (function tools or image
     input) before stream commit;
   - the bound route is degraded and a healthy route becomes eligible;
   - the session sits idle past `SESSION_IDLE_TTL_MS` (30 minutes), expiring
     the stale binding so the next request draws fresh; or
   - a new session ID starts.
4. **Fail over cleanly within tier order.**
   When a pinned provider fails before stream commit (replay-safe error), Grunt
   benches that provider according to its cooldown rules and draws the next
   eligible idle route by weight (healthy native function-tool routes weigh more than degraded or JSON-bridged peers), carrying a working-tree/output handoff when needed.

### Details

- **Score.** Each success or failure updates the route's reliability, latency
  and failure cost in `SourceStatus`, and this persists in routing history.
  The draw combines the catalog weight, fresh fleet health and
  workload-specific local reliability and latency. A degraded route, a route
  with a tool anomaly on tool turns, and a route whose admission read said no
  (with no real success since its last real failure) each draw with
  `DEGRADED_SHARE` (0.1) of their weight. A JSON-bridged route draws with
  `EMULATED_TOOLS_SHARE` (0.25) of its weight on a tool turn while a healthy
  native route is open. None of these is skipped.
  The distribution and fleet fallback are described in §4.
- **Idle first.** A first draw and a fallback (the bound source failed or is
  benched) prefer routes with no active request within the winning health rank
  and use a busy route only when no idle route in that tier is eligible. Both
  wait for pending admission checks of sources that would join the draw (each
  check bounded at five seconds) before sharing a busy route; a first draw
  waits at most `FIRST_DRAW_IDLE_WAIT_MS` (3 s) in total, and a pending check
  of a lower-tier or bridged source does not hold a higher-tier or native-tools
  request. A healthy bound session keeps its route even when it is busy and
  never waits. Admission checks are cached for 30 s and start only while a
  request is routed, at most four at a time, ordered by runtime health first and most promising first within each tier
  (answered positively most recently, then never checked, then last denied),
  so parallel subagents that start on a cold or half-expired cache still spread.
  A draw claims its route in the same tick, before any await (the fallback
  handoff runs git status and diff) and until the attempt ends, so tasks
  starting together spread over distinct idle routes; with fewer idle routes
  than tasks the rest share as before. The claim is released when the attempt
  succeeds, fails or is cancelled, or the selection is dropped.
- **Stalled inference.** An unbound automatic inference request (first draw or
  failover) that stays silent for `HEDGE_AFTER_MS` (20 seconds) may race one
  idle backup with fresh positive availability in the same or higher quality
  tier that supports the request's tools. Both routes retain their dispatch and
  consent guards. The first valid stream text or completion binds the session.
  Grunt cancels the other attempt without counting a failure. Named sources,
  already-pinned continuations, and agents that may perform local work keep a
  single attempt.
- **Coding tool eligibility.** `toolRoutable` reflects function-tool support, live availability and tool back-off. Listed routes can support function calls natively or through a JSON bridge.
- **Supported adapters.** APIs and `declarative:app` CLIs are supported under this policy. It applies to `oneshot-exec`, `acp`, `local-http` and `pty-tui` when their transports are implemented.
- **Scope.** Browser-web-chat and desktop-IDE scraping are outside the adapter policy.

  On fresh automatic tool draws, fixed-chain selection, failover and hedges,
  Grunt prefers healthy native tools by weight. A tool-capable CLI
  can carry a healthy pinned session and keeps a reduced share otherwise. Two
  bad tool replies within an hour (`TOOL_FAULT_WINDOW_MS`, with no successful
  turn between them) mark a tool anomaly, which lowers the route's share of
  tool turns (the fixed chain tries it after the other routes); the next
  successful turn clears it, and it lapses an hour after its last fault. A session pinned on an
  ineligible route during a text turn switches with a handoff when tools are
  attached.

  The scout can run the coding probe with `node scripts/qualify-tool-route.mjs --base-url https://provider.example/v1 --model <model-id>`,
  or with `node scripts/qualify-tool-route.mjs --source <grunt-source-id>` for a configured
  Grunt route. Set `QUALIFY_TOOL_API_KEY` for an endpoint that requires a bearer
  key. The probe sends identical messages and tools under `auto`, `required`,
  and two named choices. Grunt's tool pipe owns tool selection, so each turn passes
  on well-formed text or on tool calls whose names were supplied and whose arguments
  match the schema; it does not check which tool or wording the model chose.
  It also checks correlated tool-result continuation in a coding sequence.
  With `--model`, every turn must stream its first content, reasoning or tool
  delta in under ten seconds. With `--source`, every turn must finish in under
  thirty seconds, because the tool pipe holds back output until the whole
  upstream reply is in. Use the report for the exact model and adapter
  that were tested.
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
    weight.
  - A rate limit with no provider retry time (an HTTP 429, or a 429 error inside
    an HTTP 200 reply) benches for one minute, doubling on each repeat after the
    pause up to 15 minutes, and a success resets it. Adapters pass the missing
    hint through instead of filling in their own delay. Any other quota failure
    without a provider hint (HTTP 402, a message that the quota or allowance is
    used up) benches for 15 minutes. A quota a source derived itself (an account
    allowance window, a daily counter, a busy lock) benches for at most 15
    minutes; status still shows the reported reset.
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
  - Invalid function calls have their own tool hold; text turns can resume while
    tool turns wait for it. Five identical sign-in failures in a row (five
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
- **Named sources.** A request that names a source always reaches it, even
  while it is benched or its admission read says no. Benches affect automatic
  routing only. A named source that fails reports its own error.
- **Exhausted pool.** When no route can answer, Grunt returns HTTP 429 with a
  `Retry-After` (the earliest known reset, or 60 seconds), never HTTP 402.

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
Two consecutive malformed or empty tool replies, or repeated zero-tool anomalies,
quarantine a route for automatic tool turns. A synthetic maintenance request must
return the expected function call before the route reopens.

Eligible routes compete within the existing health, idle and session rules. Discounted
Thompson sampling estimates each route's chance of winning on reliability, time
to first output and generation throughput for the current workload. Local evidence
halves every (25) minutes. Catalog weights and tool-tier shares supply the initial
preference. The daemon revalidates signals by ETag every minute. Three distinct
daily install hashes are required for a fleet prior, capped at three observations.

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
