# Router

The registry lists free routes Grunt knows and accepts ratings from the daily scout.
The daemon opens routes greedily from that list, best-rated first, until it has
a warm reserve of `RESERVE_GREAT_ROUTES` (`MAX_OPEN_ROUTES`, default N = 4;
overridable via `GRUNT_MAX_OPEN_ROUTES`) healthy, unexhausted `fit: "great"`
coding routes open. The signup driver selection and handoff rules
are described below. Every request records success, failure and latency
per route. The router turns that record into a score and a back-off, and
retires a route that keeps failing. Every six hours the daemon re-reads the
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
  by `fit` (`great`, then `possible`), then by `weight`. It skips adapters
  that are disabled, retired, already open, or rated `poor`.
- **Consent.** Before acquiring providers, the daemon applies the default
  approval and opt-out rules in the [setup reference](reference.md#free-api-and-account-setup).
  The registry is the vetted list.
- **Cap.** A route counts toward the warm reserve when it is a `fit: "great"`
  tool-capable ordinary coding route (`possible` and `poor` routes do not satisfy
  the reserve), reports `available()`, is permitted by the router (registry, setup
  and cooldown checks), and is not exhausted or near-depleted (`quotaObserved`
  below 20% remaining when `limit > 0`, or zero remaining when no limit is
  reported). Normal reserve passes run signups one at a time and stop as soon as
  N healthy `great` routes are open (default N = 4, or `GRUNT_MAX_OPEN_ROUTES`)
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
    when its route is not open: each non-Google free model the anonymous CLI lists
    (`opencode models opencode`), Big Pickle first and still tried if catalog
    listing fails. Discovery, probes and signups use private temporary config,
    data and state directories, with inherited `OPENCODE_API_KEY` and config
    overrides cleared. OpenCode executes its own tools rather than returning
    tool calls to another harness.
  - Pi, with `pi` on `PATH`: each `:free` or `-free` model of the person's own
    Pi providers, except loopback providers and Google models (including
    Gemini and Gemma). Pi runs from a private temporary copy of their Pi models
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

## 2. Switching model, score, back-off, retirement

### Four-rule switching model

Grunt uses one simple, failure-only switching model for automatic (`model: "grunt"`) routing:

1. **Quality tier first (`fit: "great" > "possible" > "poor"`), with a hard coding floor on tool calls.**
   Capability tier is declared on each adapter in `registry/adapters.json` via
   `fit` (missing `fit` defaults to `possible`). On every fresh draw or
   failover, the router restricts the draw strictly to the highest eligible
   quality tier. Weak/tiny and unmeasured non-DeepSeek routes classified
   `fit: "poor"` (such as `reflection-beam`, `gemini-3.5-flash-lite`,
   `cloudflare` `gemma-4-26b`, `kenari` and `aperture-ai` `ernie-5.5-flash`,
   `anyapi` `nemotron-3.5-lightning`, and unmeasured non-DeepSeek routes like
   `exaone`, `inferall`, `orcarouter`, `omi`, and `copilot`) are forbidden on
   automatic function-tool coding draws. When every eligible `great` or
   `possible` tool route is cooling, quota-limited, or unavailable, automatic
   tool requests fail cleanly with `PoolExhaustedError`. On plain text-only requests
   (`!needsFunctionTools`), `fit: "poor"` remains a strict last-resort tier:
   they never enter the draw while any primary-quality route is eligible or
   probing within `COLD_PROBE_SETTLE_MS` (350 ms), and they only answer when
   all primary routes are down, quota-exhausted or unavailable. Observed
   latency and speed metrics only weight routes **within the same quality
   tier** and can never promote a lower tier over a higher tier.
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
3. **Switch only on failure, primary recovery from last-resort, expiry, or a new session.**
   Once a session is pinned to a healthy primary provider, it stays pinned
   across turns without mid-session speed-chasing or performance switches. It
   switches providers **only** when:
   - the pinned provider fails, hits quota, becomes unavailable/retired, or
     cannot satisfy the turn's required capability (function tools or image
     input) before stream commit;
   - the session was temporarily served by a last-resort (`fit: "poor"`) route
     during an outage and a primary-quality route becomes eligible (or probes
     ready within `COLD_PROBE_SETTLE_MS`);
   - the session sits idle past `SESSION_IDLE_TTL_MS` (30 minutes), expiring
     the stale binding so the next request draws fresh; or
   - a new session ID starts.
4. **Fail over cleanly within tier order.**
   When a pinned provider fails before stream commit (replay-safe error), Grunt
   benches that provider according to its cooldown rules and draws the next
   eligible idle route in strict quality-tier order (`great`, then `possible`,
   then `poor` last-resort; native function-tool routes before JSON-bridged
   routes within the tier), carrying a working-tree/output handoff when needed.

### Details

- **Score.** Each success or failure updates the route's reliability, latency
  and failure cost in `SourceStatus`, and this persists in routing history.
  Within the winning quality tier, the draw combines the catalog weight,
  fresh fleet health and workload-specific local reliability and latency.
  The distribution and fleet fallback are described in §4.
- **Idle first.** A first draw and a fallback (the bound source failed or is
  benched) prefer routes with no active request within the winning quality tier
  and use a busy route only when no idle route in that tier is eligible. Both
  wait for pending admission checks of sources that would join the draw (each
  check bounded at five seconds) before sharing a busy route; a first draw
  waits at most `FIRST_DRAW_IDLE_WAIT_MS` (3 s) in total, and a pending check
  of a lower-tier or bridged source does not hold a higher-tier or native-tools
  request. A healthy bound session keeps its route even when it is busy and
  never waits. Admission checks are cached for 30 s and start only while a
  request is routed, at most four at a time, ordered by quality tier first
  (`great`, `possible`, then `poor`) and most promising first within each tier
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
  tier that passes the request's tool qualification gate. Both routes retain their dispatch and
  consent guards. The first valid stream text or completion binds the session.
  Grunt cancels the other attempt without counting a failure. Named sources,
  already-pinned continuations, and agents that may perform local work keep a
  single attempt.
- **Coding tool eligibility.** `toolRoutable` reflects function-tool support, coding fit and live availability. A `great` or `possible` route with native tool support may qualify by default. A JSON bridge earns `toolQualified: true` by passing the coding probe.
- **Supported adapters.** APIs and qualifying `declarative:app` CLIs are supported under this policy. It applies to `oneshot-exec`, `acp`, `local-http` and `pty-tui` when their transports are implemented.
- **Scope.** Browser-web-chat and desktop-IDE scraping are outside the adapter policy.

  On fresh automatic tool draws, fixed-chain selection, failover and hedges,
  Grunt prefers healthy native tools within the same fit tier. A qualified CLI
  can carry a healthy pinned session or serve when no healthy native peer is open. Live tool faults
  quarantine either kind of route on tool turns. A session pinned on an
  ineligible route during a text turn switches with a handoff when tools are
  attached. The qualification gate applies to automatic tool turns.

  Run the probe with `node scripts/qualify-tool-route.mjs --base-url https://provider.example/v1 --model <model-id>`,
  or with `node scripts/qualify-tool-route.mjs --source <grunt-source-id>` for a configured
  Grunt route. Set `QUALIFY_TOOL_API_KEY` for an endpoint that requires a bearer
  key. The probe sends identical messages and tools under `auto`, `required`,
  and two named choices to verify that selection changes with `tool_choice`.
  It also checks schema-valid arguments and correlated tool-result continuation
  in a coding sequence. Every turn must stream its first content, reasoning or tool
  delta in under ten seconds. Use the report for the exact model and adapter
  that were tested.
- **Images.** A request with an image in the newest user message or a tool
  result that the assistant has yet to act on requires an adapter that supports
  image input. If none can handle the request's tools and modality, the router
  returns HTTP 400. Quota and cooldowns follow the normal pool policy.
  An older image can go to a text-only adapter as `[image omitted]`, with a
  filename or alt text when the client supplies a label. Surrounding text and
  tool result IDs are preserved. Image-capable adapters receive the original
  image content, including images from earlier turns.
- **Back-off.** Upstream failures, timeouts and refusals normally bench the
  route for 15 minutes. Each identical repeat within 6 hours doubles that
  delay, up to 2 hours. An invalid function-call response starts at 30 seconds
  instead. Explicit HTTP 5xx retry hints bypass multiplication and are bounded
  to 1 second–24 hours, except repeated HTTP 529 overload responses, which honor
  the provider's hint on the first failure, treat concurrent stragglers inside an
  active cooldown as the same episode, and escalate from a 60-second floor
  (60s, 120s, 240s, then 15-minute retirement on the 5th) across sequential
  post-cooldown overload errors. Local request-shape refusals (`failureReason`
  `request_*`: unsupported tools, a tool schema, oversized prompts exceeding a
  route's context or byte limit, or tool conversation the adapter refused before
  any provider was reached) set no back-off at all. Routes declaring a verified
  hard body cap (`maxRequestBytes`) or an automatic conservative input-token
  ceiling (`maxInputTokens`) are skipped pre-flight when the prompt exceeds
  their limit; explicit source selections still reach token-guarded routes so
  token-efficient prompts or higher-tier accounts are never rejected locally. A
  source uses a one-minute base for gateway/overload errors (HTTP 502, 503, 504,
  524, 529), connection resets/timeouts, cut streams and output deadlines. MillionSeek
  uses a thirty-minute base. Consecutive outages double that delay up to two
  hours. A parallel failure inside the delay does not extend the slow cooldown.
  Alternating outage symptoms share one retirement streak. Invalid function
  calls have their own escalating tool hold. Text successes preserve it until
  a tool turn succeeds or a synthetic function probe returns the requested valid call.
  An overlapping outage or quota hold keeps its own deadline. Text turns can
  resume when that deadline passes while tool turns still await tool recovery. Quota failures use the provider's reset time instead;
  successful recovery preserves that quota deadline. Missing installations
  and expired logins stay barred until a successful health check.
  On the first upgrade to Kilo's free-model rotation, routing history clears
  the legacy Particle-only Kilo quota hold so other free models can be tried.
  Other holds and subsequent quota holds from exhausting the pool persist.
- **Retirement.** On the **5th consecutive failure of the same class**, each within
  6 hours of the last, the route is retired. Quota failures never count
  toward this, and neither do local request-shape refusals or hinted server errors
  outside the outage class. Gateway outages count even with a Retry-After hint. Identical
  non-quota failures still count during a quota hold. A retired route gets no
  traffic, including explicitly named requests, until it reopens (below),
  doesn't count as open (so the next pass opens a replacement), and isn't
  re-signed up.
- **Return.** Four things bring a retired route back:
  - maintenance can check the route when its cooldown expires, under the same
    cross-process lock and quiet gap as daily checks. A due retired route may
    take a single live trial when no other eligible route remains. Success
    clears retirement. Failed trials double the reopen delay up to four hours,
    with a minimum of the applicable slow-upstream cooldown;
  - a successful reply, which includes the daily access check (that check
    probes the source directly);
  - a newer registry publication that changes its entry (a weight-only change
    does not count, because every registry write rescales its tier);
  - a restart more than 6 hours after its last failure, because history keeps
    back-offs for 6 hours.

## 3. Slow loop, hot-add and scout mapping

- **Loop.** `RegistrySync` fetches the registry every `REGISTRY_INTERVAL`
  (6 h, aligned to UTC midnight), keeping the ETag and the newer-publication
  rule. After each fetch it starts the [usage telemetry send](#4-usage-telemetry)
  without waiting for it, and starts one acquisition pass. Between syncs,
  acquisition is triggered dynamically by usage need:
  - **Reserve dip on route drop:** whenever a route leaves the open set (an
    observed availability loss, bench, quota hold, retirement or bar) and fewer
    than N healthy `great` routes (default 4) remain open.
  - **Concurrency saturation:** when a request is dispatched and active
    concurrent requests are at least the count of ready, unexhausted `great`
    coding routes while the reserve is below N.
  - **Pre-exhaustion quota warning:** when a `great` coding route observes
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
  updates three optional fields per adapter in `registry/adapters.json` (and
  `site/registry.json`; see [reference](reference.md#sources-and-app-sessions)):

| Scout column | Registry field | Effect in the daemon |
|---|---|---|
| Fit Great / Possible / Poor | `fit: "great" \| "possible" \| "poor"` | Great and Possible are opened, in that order, and form the primary routing tiers (`great` strictly ahead of `possible`). Poor routes are never opened and stay quarantined as a strict last-resort routing tier, used only when no primary route is eligible. A missing `fit` counts as Possible. |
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

Eligible routes compete within the existing fit, idle and session rules. Discounted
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

Daily scouting reads public model catalogs and caches consecutive daily probe
observations in Actions. A draft PR carries the evidence for newly free models,
probation, or retirement, including dated probe results, fleet fault counts,
and distinct-install counts for each observed day (up to 14 days). A missing
fleet sample is recorded as null. Protected and unsupported catalogs remain
inconclusive. Candidate endpoint mappings follow the provider API documentation
([Kyrune](https://kyrune.com/docs), [AxForge](https://axforge.ai/docs/glossary/),
[Inferbase](https://inferbase.ai/docs/getting-started/quickstart), and
[TokenRouter](https://www.tokenrouter.com/docs/openclaw-setup/)).
Promotion requires zero pricing plus a supported frontier family and an explicit
generation capability in the catalog metadata.
A disappeared model must previously have been observed in the catalog.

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
