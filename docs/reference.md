# Grunt reference

Grunt uses `usegrunt`, the `grunt` model/provider ID, `GRUNT_*` settings, and
`~/.config/grunt` (or `GRUNT_CONFIG_DIR`).

[Website](https://grunt.run) · [npm package](https://www.npmjs.com/package/usegrunt) ·
[Vision](../VISION.md) · [Changelog](../CHANGELOG.md) · [Project instructions](../CLAUDE.md)

![npm version](https://img.shields.io/npm/v/usegrunt)
![Node version](https://img.shields.io/node/v/usegrunt)
![npm downloads](https://img.shields.io/npm/dm/usegrunt)

## Compatibility with existing installations

Use `usegrunt` for setup and updates, `grunt` as the local model, and
`GRUNT_*` for environment settings. Setup and update only manage the
`grunt.service` (Linux), `ai.grunt.service` (macOS), and Grunt Task Scheduler
(Windows) identities and resolve state solely from `GRUNT_CONFIG_DIR` or the
default Grunt configuration directory. Operators with older pre-rename installations must migrate their service unit
and `GRUNT_*` environment variables, and either move their state into the
default Grunt configuration directory or set the same `GRUNT_CONFIG_DIR` for
both the service and CLI before upgrading to this release.
The former `usegrunt add <base-URL>` command belonged to the retired custom router.
Current installs take a provider ID from the supported list.

## Continuous integration and static site

The public repository runs CI on standard GitHub-hosted Ubuntu runners. The
workflow runs lint, tests, build and the operator's offline verification suites.
It refuses to run while the repository is private and does not upload artifacts
or use Actions caches. Static site deployment and npm publication remain separate
from CI; their workflows are not enabled by turning CI on.

`site/` is served directly on GitHub Pages (`https://grunt.run`), including
`registry.json` (the published form of `registry/adapters.json`) and an
identical static copy at `/v1/registry` for older daemons. There is no Grunt gateway
server, SQLite admin backend, custom web dashboard, Jev, billing, roster
service, worker tooling or monorepo.

### Manual npm publishing

After the version bump and changelog land, a collaborator with write access
can open the [publish usegrunt workflow](https://github.com/bananaman614305/grunt/actions/workflows/publish.yml),
select **Run workflow** on `main` and enter the version from `package.json`.
The workflow tests, builds, publishes and verifies the package. **Verify only**
checks npm authentication and previews the archive without publishing.

Set up the npm trusted publisher for `bananaman614305/grunt` and `publish.yml`
with permission for `npm publish`. A new configuration expires if its first
successful publish takes more than two days. See the
[npm trusted publishing docs](https://docs.npmjs.com/trusted-publishers/#trusted-publisher-configuration-expiry).

## Use grunt as your harness's model

Run `npx usegrunt` with an up-to-date Node 22 or 24 LTS. Setup copies the
bundled daemon and starts it under your user account on Linux with systemd,
macOS with launchd, or Windows with Task Scheduler. On Windows it also starts
at sign-in without elevation. The daemon entry point is `grunt-local`.
Squire also needs a usable browser/display path. A headless remote
server may need display helpers such as Xvfb/noVNC. Missing prerequisites are
reported for repair. See the [signup verification rules](#free-api-and-account-setup).
Mistral Vibe separately needs `uv` or Python 3.12+.
Setup installs the vetted adapters. Supported account flows use Trusty Squire,
and Nous uses Hermes's device login.

Grunt pools free provider quota behind one local model ID. Your coding harness
runs the agent loop, tools and any subagents. Setup prints the command for
each connected harness.

```sh
claude --settings ~/.claude/grunt.settings.json --model grunt
usegrunt codex
OPENCODE_CONFIG=~/.config/opencode/grunt.opencode.json opencode
pi --provider grunt --model grunt
```

Use `usegrunt status` to see the profile launch commands again. They use your
actual `CLAUDE_CONFIG_DIR` and `XDG_CONFIG_HOME` paths. The Codex launcher
finds its profile under `CODEX_HOME`.

Grunt requires anonymous usage telemetry. It sends counts and timing summaries
directly to US PostHog under a hashed, randomly generated install ID. Setup
announces that telemetry is on. See the event schedule, fields and exclusions in the
[usage telemetry reference](router.md#4-usage-telemetry).

### Build from source

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/local/main.js setup
# Published package: npx usegrunt setup; installed bin: usegrunt.
```

It binds only `127.0.0.1:8788`. `GRUNT_PORT` changes the port. It provides
`GET /v1/models`, `GET /v1/status`, Chat Completions, Anthropic Messages, and OpenAI Responses,
including SSE. Choose model `grunt` for automatic source selection, or a source
id such as `opencode`. Keep this endpoint on your own machine.

The local chat, messages and responses endpoints accept the request header
`X-Grunt-Context: public`. It enables eligible requests through model `grunt`
or the explicit source ID `freepi`, subject to the source's consent and request
restrictions. Setup automatically records Free-Pi’s current trace-sale policy.
Set it only when the full text and tool
payload can be retained, reviewed by staff and used for training, and contains
no secrets, confidential business information or other people’s personal data.

An image in the newest user message or a tool result the assistant still needs
to act on requires an image-capable adapter. Text-only adapters get short
placeholders for earlier images. See the [routing details](router.md#2-switching-model-score-back-off).

Automatic selection (`grunt`) sends requests containing function tools
only to sources that return tool calls to the caller's harness. API sources
forward function definitions through the provider's native tool interface.
Supported CLI apps, including OpenCode and Mistral Vibe, use the MCP tool
proxy for client tools. When no tool-capable source is usable, grunt returns
an error. Grunt extracts cwd from harness context (including environment
blocks), accepts an explicit absolute `cwd`, and otherwise uses the daemon's
working directory. It logs the chosen directory. Check it before asking for edits.
Text and function-tool turns are translated across APIs. Native Responses tools
require a compatible delegate; ordinary Chat Completions sources accept function
tools. Unsupported tools and media blocks return an
error rather than silently losing context. A request on automatic selection
that carries a non-function tool (such as Codex's hosted `web_search`) fails at
once with HTTP 400 `invalid_request_error` naming the tool type. No source is
tried and none enters cooldown; disable the hosted tool in the client.

### Parallel work

Grunt provides no parallelism of its own; the harness does. Claude Code, Codex
and OpenCode run native subagents, and with the grunt files from setup (see the
[Claude Code](#claude-code), [Codex](#codex) and [opencode](#opencode) sections)
each subagent's model calls arrive as ordinary requests. Pi has no subagents.

- **Each subagent is its own task.** A task is keyed by the working directory
  and the user turns it holds, and a subagent starts from its own prompt, so
  Grunt draws an eligible source for it via Thompson sampling like any new task. Parallel subagents
  therefore spread across sources and run concurrently.
- **Stickiness.** A subagent stays on its source for its whole run, including
  tool results and retries, and moves, with a handoff, only when that source
  returns a 429, fails past tolerance or loses its login. Managed pools always
  select eligible (`score > 0`) routes via Thompson sampling and stay sticky. A source with no registry entry, such as
  explicitly enabled Codex, is a last resort: it runs only when named as a model
  or after every routed source fails.
- **Notifications.** Codex reports a finished subagent to its orchestrator as a
  `<subagent_notification>` user message and Claude Code as a
  `<task-notification>`. A message holding only such notices is not a new turn,
  so the orchestrator keeps its task and source (0.9.12 and later). The model
  still sees the notice; real text in the same message still starts a new task.
- **Quota.** Parallel subagents draw on free quota faster than one session, and
  each source's limits are unchanged. Grunt does not throttle them. The answer
  is more sources: the scout keeps adding them, and `npx usegrunt add` adds one.
  A source that hits its limit is barred until it clears and its tasks continue
  on the next source.
- **Hosted tools.** A request that carries a hosted tool such as Codex's
  `web_search` gets HTTP 400, so keep those tools disabled in the grunt profile.

### Routing performance and operator checks

Local routing performance and failure back-off persist across daemon restarts.
`usegrunt efficiency metrics` reads durable hourly measurements without
probing providers. Host verification timings distinguish execution from waiting
and reuse. Offline fixed-workload, fallback-replay and metadata benchmarks
compare trusted local checkouts with correctness checks and failures included.
See the [measurement commands and limits](efficiency.md#measure-changes-offline),
the [passive collector](passive-efficiency.md) and the
[round-three results](efficiency-round3-results.md).

Operators can configure a private execution host for required release checks,
a builder-recorded review tied to the tested commit, merging the exact tested
tree and verified GitHub Pages publication. The host uses an explicit read-only
channel manifest at launch. Credentials and signing authority stay outside the
coding interface. See [execution efficiency](efficiency.md).

### Grunt coding eval

Run the eval on the Linux host with Pi and the managed Grunt extensions installed and Grunt listening on `127.0.0.1:8788`. Use Node 22.18 or newer. Point `GRUNT_EVAL_APM_REPO` at a Git source that can serve the pinned APM commit. A local bare mirror works for unattended runs.

```sh
GRUNT_EVAL_APM_REPO=/path/to/apm.git OPENBW_MPQ_DIR=/path/to/sc-mpq npm run eval
```

The run uses four fixed tasks and their pinned commits. APM's two checks run the page module and real UI controller against a simulated engine and network. They need no Blizzard assets. `OPENBW_MPQ_DIR` points Pi's tools at the host's assets if it runs APM's own tests. `npm run eval -- --check-fixtures` checks that every frozen baseline fails its hidden assertion without sending inference requests.

The runner starts a managed Pi session and a vanilla `--no-extensions` session together for each task. Both have up to 15 minutes from the same start. Each works in its own temporary checkout. Pi stays open between prompts and reopens the same session ID if the process exits. Managed Pi uses the installed Grunt extensions plus the installed compaction and retry settings. Its audit can read the installed Grunt configuration. Both use the installed `grunt/grunt` model configuration on the same daemon. The runner grades the checkout after each turn and stops an arm once its acceptance check passes.

When launching the eval, set `GRUNT_PI_CONTEXT_PRUNER`, `GRUNT_PI_RECEIPTS`, or `GRUNT_PI_OUTLINE_HASHLINE` to `0` to disable that add-on in managed Pi or `1` to enable it over a saved setting. The JSON result records the selected overrides in `managedPiEnv`.

The table goes to standard output and a Markdown file. The accompanying JSON gives individual task scores, provider and model counts, diagnostic coverage, and request composition byte counts. Files default to `${XDG_STATE_HOME:-~/.local/state}/grunt-eval` and can be redirected with `GRUNT_EVAL_RESULTS_DIR`. Use `GRUNT_EVAL_PI` to select the Pi executable, `GRUNT_EVAL_PI_PROFILE` to select the managed profile, or `GRUNT_EVAL_GRUNT_REPO` to use a local Grunt mirror.

- **Tasks passed** counts passing hidden checks across the four tasks.
- **Reported tokens/pass** divides reported input and output tokens from tagged daemon attempts by tasks passed. Audit calls to other endpoints are outside this counter. Daemon input tokens already include any cache reads. A `≥` indicates incomplete usage. A dash indicates that no ratio was available.
- **Metered attempts** shows attempts with both input and output counts. **Request composition** shows requests with byte counts.
- **Provider/model turns** counts successful client requests by the serving attempt for each task and arm. Grunt's reported model labels are used as-is. Counts represent routing exposure when several models contribute to one task. Missing model labels appear as unreported.
- **Wall min** adds the time each arm used across the task windows. **Stuck min** counts complete one-minute intervals with no Pi tool completion, including time spent waiting for a provider.

For a Grunt behavior change, run the same suite before and after activating the change and put both tables in the pull request. Evaluate one behavior change at a time. Crash fixes are exempt.

#### Nightly schedule

Install the runner in a stable directory and set up a user service called `grunt-eval.service`. Use absolute paths for Node and Pi so the schedule works independently of a login shell. The service runs the same entry point as `npm run eval`.

```ini
[Unit]
Description=Run the paired Grunt coding eval

[Service]
Type=oneshot
WorkingDirectory=/absolute/path/to/grunt
Environment=GRUNT_EVAL_APM_REPO=/absolute/path/to/apm.git
Environment=GRUNT_EVAL_PI=/absolute/path/to/pi
Environment=OPENBW_MPQ_DIR=/absolute/path/to/sc-mpq
Environment=PATH=/absolute/path/to/node-bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/absolute/path/to/node src/eval/run.mjs
TimeoutStartSec=75min
```

Install the service and [timer](../src/eval/grunt-eval.timer) under `~/.config/systemd/user/`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now grunt-eval.timer`. The timer runs at 03:00 local time. The journal records the same table written to the results directory. Read it with `journalctl --user -u grunt-eval.service`.

### Subworkers (removed)

Grunt no longer provides its own parallelism: the proposal and tool-using
subworkers, the `/v1/workers/*` routes, `usegrunt workers ...`, the
`grunt_delegate`, `grunt_spawn`, `grunt_coordinate` and `grunt_worker_*` tools
and the Pi `--grunt-agent-workers` flag are gone. Claude Code, Codex and
OpenCode have native subagents, and they work through Grunt like any other
agent loop: each subagent's model calls are ordinary requests that Grunt routes
(a harness's own subagent notices keep the parent task on its source). Pi has no
equivalent, so Pi users no longer get parallel workers.

Compatibility for installed clients: every `/v1/workers` route answers HTTP 410
`{"ok":false,"code":"unavailable","error":{"type":"removed",...}}`, `usegrunt
workers ...` prints a removal notice and exits 1, and the Pi extension still
loads from `dist/local/worker-pi.js` and ignores `--grunt-agent-workers` and
`--grunt-worker-port`. `/v1/status` no longer includes `workers`. Artifacts a
retired daemon retained under `worker-retention/` and `workers/` in the config
directory are no longer managed or applied by Grunt; inspect or delete them by hand.

### Background jobs, checkpoints and Pi release tools (removed)

Grunt no longer provides Pi background command jobs or execution checkpoints:
the `grunt_job_*`, `grunt_checkpoint_*`, `grunt_verify_release*` and
`grunt_release_*` Pi tools, `usegrunt jobs ...` and the `GRUNT_JOBS_STATE_DIR` and
`GRUNT_CHECKPOINT_STATE_DIR` settings are gone. Pi is no longer a parallel or
agentic platform for Grunt. Claude Code, Codex and OpenCode have their own
background tasks and subagents, and they work through Grunt as ordinary routed
requests.

Compatibility for installed launch commands: the Pi extension at
`dist/local/execution-pi.js` (and `dist/local/worker-pi.js`) still loads and
accepts and ignores `--grunt-agent-workers`, `--grunt-worker-port`,
`--grunt-background-jobs`, `--grunt-checkpoints` and `--grunt-publication`, so an old
launch line does not fail; it registers no tools. `usegrunt jobs ...` prints a
removal notice and exits 1. State left under `~/.cache/grunt/jobs` and
`~/.cache/grunt/checkpoints` is no longer read; delete it by hand.

The operator-owned execution host (`usegrunt execution-host`) for required release
checks and publication, and its read-only channel manifest, are kept. It no longer
runs a reviewer: the builder records its own review of the exact verified commit
and tree with the new `review-record` channel request; see
[execution efficiency](efficiency.md).

### Source dashboard

```sh
npx usegrunt status --watch
npx usegrunt status --json
npx usegrunt status --watch --port 8792
```

`usegrunt status` shows the current provider and dispatched model for each
in-flight route, the last successful route, and each provider's state and
quota. Provider-reported balances include their observation time. Estimates
use local usage and published limits when the daemon has complete coverage for
the quota window. Unknown balances stay unknown. Cooldown and quota reset are
shown separately. A plain snapshot also lists launch commands for installed,
configured coding tools.

`usegrunt status --watch` opens a live terminal view. `--json` prints the
existing structured pool snapshot. The plain report reads local
`GET /v1/status`, `GET /v1/observe?limit=0`, and aggregate diagnostics when
needed for quota estimates. Status reads do not start the daemon, run provider
health checks, or send inference.
Run `npx usegrunt update` if the daemon predates the status or observation API.
`usegrunt --help` prints command usage without starting the daemon.

The watch view uses green for a source with an observed successful reply, cyan
for an active request, blue for connecting/verifying, yellow for a required
approval or rate limit, red for an error, and gray for unavailable, disabled or
unobserved sources. Available credentials alone do not count as a verified
reply. Concurrent source requests have individual activity counts. A failed or
stale status fetch replaces the healthy banner with an explicit offline state.
Last-reply timing measures the latest successful source call, not a live speed
test. Retry times describe a reported delay or Grunt's routing cooldown, not a
guaranteed upstream quota reset. Registry model labels describe configuration;
they do not attest to a provider's physical model. Balances are not invented.

Arrow keys select a source, Enter toggles its details, `d` shows or hides
disabled sources, and `q`/Ctrl-C exits the watch view while the daemon keeps
running. `a` gives foreground-setup guidance. Narrow panes omit model and
timing columns. `NO_COLOR` disables color; labels and symbols still describe
every state. Piped output and dumb terminals print one snapshot without cursor
control sequences. `--watch --json` is rejected rather than emitting a mixed
interactive stream.

Port selection is `--port`, then `GRUNT_PORT`, then the private numeric
`installed-port.json` saved by successful setup, then 8788. Existing installations
on a custom port can pass `--port` until setup records it. For example, Chad uses
`usegrunt status --watch --port 8792`. Invalid saved configuration fails safely.

The npm package includes the Agent Skill at `dist/skills/grunt-status/SKILL.md`.
Point your harness at that directory using its skill loader, or copy it into
its skills directory. In Pi, register the installed package with
`pi install "$(npm root -g)/usegrunt"` after a global npm install (Pi reads
`package.json`'s `pi.skills` manifest entry), then invoke
`/skill:grunt-status` from a Pi session using Grunt. The skill runs the
installed `usegrunt` on the daemon host and shares the status summary.

Setup uses a separate live table. Open the dashboard in a second terminal to
watch and inspect the pool during [setup](#free-api-and-account-setup). Closing
setup before completion pauses unfinished signups. Verified daemon routes
remain usable.

`/v1/status` uses the same loopback Host/Origin restrictions as inference and
`Cache-Control: no-store`. Its version-1 JSON contains the snapshot timestamp,
top-level `poolState` (`idle`, `working`, `switching`, `transient_error`,
`globally_exhausted`; `provider_exhausted` remains accepted for compatibility
with older daemons, while current daemons report `idle` or `working` whenever
at least one route can still serve requests) and `pool` summary, active call
count, and per-source observations including safe failure codes, `failureCause`,
HTTP status, last success/timing, and finite retry timestamps when known.
`checkedAgoSeconds` is the age of the last admission or reply evidence;
`routable` is true whenever the source is eligible to receive a request
(`ready`, `available`, or `answering`), while `probeFresh` is true only when
the cached admission check is still within the 30-second freshness window.
Neither field guarantees dispatch. Observations reset
when the daemon restarts, then rebuild from normal runtime activity.

### Persistent local diagnostics

The installed daemon separately retains safe diagnostic events across restarts
in `diagnostics.db` under its private configuration directory. The directory must
be owned and mode `0700`; the database must be owned and mode `0600`. Default
retention is thirty days, bounded to 50,000 events. Storage failure must not block
inference: diagnostic health exposes unavailable storage, queued writes and
dropped events instead of presenting incomplete history as complete.

| Method | Loopback route | Result |
| --- | --- | --- |
| GET | `/v1/diagnostics/events` | Oldest-first events. Supports `after` cursor, `source`, `requestId` and `limit` (1–500). Pass `details=1` to include eligibility, failure detection, accepted output and validated account availability. |
| GET | `/v1/diagnostics/summary` | Request/attempt and reported-usage totals, unknown-usage counts, storage health and stream identity; optional `since` timestamp in milliseconds. |
| GET | `/v1/diagnostics/metrics` | Durable hourly aggregates independent of raw-event retention; optional `since`/`until` Unix milliseconds, aligned window, histograms, limits and ingestion/coverage health. |
| GET | `/v1/diagnostics/traces/:id` | Retained events correlated to one request ID. |

These endpoints retain the daemon's loopback Host/Origin checks and return
`Cache-Control: no-store`. Replacing the database creates a new stream identity.

`usegrunt efficiency metrics` reads the hourly endpoint. Its histogram percentiles
are bounds, and its whole-hour buckets are not exact arbitrary-window totals.
See [measurement commands and coverage limits](efficiency.md#retain-a-usable-beforeafter-baseline).
Older runtimes need activation of the updated package to expose this endpoint;
the [separate passive collector](passive-efficiency.md) can preserve their existing
events without a restart.

Local inference responses include `X-Grunt-Request-Id`, including rejected JSON
and content-type requests, so failures can be found in the journal. Logical
requests, individual provider attempts and transports have distinct events.
Trace metadata can show chosen source/model IDs, explicit source pinning,
fallbacks/skips, durations, actual observed HTTP status, bounded retry timing,
safe network error codes and available native exit status. Failed attempts can
also include an allowlisted validation or native stop reason. The journal
records no prompt, reply, code, request body, raw provider error, header value
or native output.
Source/model labels do not establish a physical-model attestation. Unknown token
usage stays absent and is counted separately from known zero usage.

#### Repeated Claude Code reads

For Claude Code requests to the messages endpoint, the local diagnostics
journal can record counts and sizes of repeated text tool results. The
`request.start` composition reports `repeatedTextResults`, `repeatedTextBytes`,
`eligibleReadResults`, `eligibleReadBytesSaved` and `projectedReadBytesSaved`.
The first byte count measures repeated UTF-8 text. The savings fields compare
compact JSON representations. Original composition totals describe the incoming
request. No duplicate lookup table persists across requests.

Set `GRUNT_CLAUDE_CONTEXT=project` at daemon startup to replace eligible
duplicate results with references to a visible earlier tool call. Leave it
unset for measurement only. A matching Read requires the same input and exact
text, at least 4 KiB per result and 64 KiB of plain tool text across the request.
The four latest result turns, errors, images, receipts and cached prefixes
stay intact. Automatic cache control or ambiguous IDs disable replacement.
The original client transcript stays intact. A model may still have more
difficulty following a reference. Check task correctness and cache usage before
enabling this option in daily work.

Run `pnpm exec tsx src/local/claude-context-benchmark.ts` offline to measure
compact JSON bytes and the router’s input token estimates with projection
on and off. The benchmark checks that short histories and unique reads stay
intact. For repeated reads of unchanged and edited files, it resolves each
reference and compares the full decoded history with the original. This checks
reconstruction only. Provider token usage and model accuracy remain unmeasured.

A successful `attempt.finish` can also carry content-free ending metadata, readable
per attempt from the events and trace routes: `finishReason` (the provider's
finish_reason mapped to `stop`, `length`, `tool_calls`, `content_filter`,
`function_call` or `other`; an unrecognised value is recorded as `other`, never as
the provider's text), `hadToolCalls` (whether the reply carried parsed tool calls)
and `reasoningTokens` (only when the provider reports it). Adapters that do not
report an ending record none. These fields stay in the local journal and are
never sent in telemetry. A reply from
Kilo, Reflection Beam or any adapter that reports an ending, whose finish_reason
says `tool_calls` or `function_call` but which holds no parsed call, is an invalid
sample (`response_tools`): the task continues on another source after a brief
cooldown. Kilo and Reflection Beam also ask once more first. A legitimate
text-only `stop` reply is unchanged, and reply text is never parsed or altered.

When an HTTP request fails before any response, the request log records the
class of the innermost cause as a fixed label (for example `errorName: "SocketError"`)
next to any known network code. Only standard JavaScript and Node fetch error
classes are named; any other name is recorded as `other`. The error message is
never recorded, because it can hold hosts or keys.

Openference reply diagnostics distinguish `stream_read` (transport read),
`stream_format` (invalid SSE framing), `stream_incomplete` (missing completion)
and `stream_cleanup` (reader cleanup). JSON, model, content and tool validation
retain their own fixed reasons without retaining stream contents or exception text. A reader-cancellation
cleanup failure does not discard an otherwise accepted reply or replace its original failure;
provider cooldowns, cancellation and fallback behavior remain unchanged.

Chat Completions clients requesting `stream_options.include_usage: true` receive
a final SSE usage chunk before `[DONE]`. It carries measured input/output totals
when both are reported and `null` when complete usage is unknown. Other chunk
usage fields are `null`; no inferred token count is substituted. Diagnostics
separate trusted client and worker actors where recorded, without backfilling
actor identities for older events.

### Daily maintenance

Daily maintenance is independent of registry downloads and onboarding. A private,
atomic `maintenance.json` retains each configured provider's last attempt,
completed check, safe outcome and next due time. One check runs at a time. After
it settles, the queue waits 60 seconds plus 0–30 seconds of random jitter before
starting another. Restarting does not replay the whole batch or bypass the quiet
gap. In-flight checks reserve a bounded startup window in case the daemon exits
before saving their result. Shutdown aborts its owned check and waits for actual
cleanup before releasing the queue.

Runtimes sharing a private configuration directory coordinate with a separate
`maintenance-lock.db` SQLite transaction, not the diagnostics database. A busy
sibling defers rather than overlapping checks; a process exit releases its lock.
The owner reloads current state before saving, retains other runtimes' provider
entries and preserves the shared quiet gap. Installed curated sources and
explicitly installed opt-ins are covered; disabled and custom sources are skipped.
The owner maintenance rollout is documented in the private operator repository.

A successful reply within the past 24 hours satisfies a check if no newer error
or cooldown has invalidated that evidence. Otherwise maintenance makes one
exact-source hello request with a 1,024-token output cap and a private empty
working directory. Normal sharing, free-model, plan and billing guards still
apply. A different provider cannot answer that probe through failover. Checks
consume free inference allowance when a fresh reply is needed; the output cap
does not cap native CLI input/context overhead.

Free-Pi's idle check uses its metadata-only health check, without creating a session
trace. Its idle check still requires current source-specific consent.
The maintenance result records `metadata` evidence, which does not establish a
fresh generated reply or clear an inference cooldown. A recent successful user
reply still satisfies its daily check as `reply` evidence.

Foreground-owned sources, current user requests and routing cooldowns defer the
check. An update pauses the queue while existing routes remain usable until the
runtime is ready to replace. Deferred work retries later without being counted
as healthy; provider retry delays are honored. A source that needs sign-in is reported for foreground
setup. Maintenance does not invoke provisioning, install tools, create accounts,
invalidate authentication receipts or launch browser repair. The setup wizard
has a [separate setup flow](#free-api-and-account-setup). Source details and `--json`
expose cached maintenance timing/outcome/evidence without starting new checks.
Each source's optional `maintenance` object contains `nextCheckAt` and, when
known, `lastAttemptAt`, `lastCheckedAt`, `outcome`, `evidence` and a safe `code`.
Timestamps are milliseconds since the Unix epoch.

The queue starts automatically in every installed daemon running 0.6.9 or later;
it is per user and uses that user's configured providers, consent and accounts.
No separate cron job is required. New setup installs it with the daemon.
Existing users run `npx usegrunt update` to replace their saved background
runtime. The updater resolves the latest official npm release itself, verifies
the package integrity, stages the daemon, then
replaces the managed runtime and restarts the existing service. It preserves
service configuration, custom ports and sources, account grants, consent,
native authentication and `maintenance.json`. It does not invoke the signup
wizard. If startup verification fails, it restores the previous runtime. A
stopped Linux service or Windows task remains stopped. On macOS, the existing launch agent must
be running before update; an unloaded or waiting job is rejected safely rather
than changed while it might restart itself. An older local CLI that lacks the command can
bootstrap with `npx usegrunt@latest update`.
A newer CLI or npm publication alone does not upgrade an older service.
Checks need the machine and daemon to be running; overdue work resumes after
downtime, with normal staggering and deferral rules.

### Free API and account setup

Since version 0.6.7, Grunt starts routing as soon as the first provider is
verified, while remaining signups continue.

`npx usegrunt` (or `npx usegrunt setup`) starts the terminal wizard. In a wide
interactive terminal it opens with a short animation (any key skips it; CI,
pipes and narrow terminals get a one-line title). After checking prerequisites,
setup pulls the free service list from the grunt registry, falling back to the
saved or bundled list silently. Earlier bundles included OpenCode, Kilo and Zro
in the stable tier, plus
Token Harbor, Runcrate, Mistral Vibe Free, LiveKit, Pollinations, BeatAPI,
Perch, Nous, Kenari, Numes, Darus, Aperture, Fikra,
Openference, Reflection Beam, 100milionseek and Free-Pi as experimental sources.
See the [current registry](../registry/adapters.json) for the active list.
Temporary offers have expiry guards.
Free-account eligibility still applies. Setup automatically records Free-Pi’s material policy. Free-Pi still requires
reviewed public context on every request.

The wizard enables free sources by default and connects the selected coding
tool. It installs the persistent daemon once before provider jobs.
Providers still being prepared are excluded from normal routing and bulk
availability probes.

The default wizard runs provider jobs one at a time; the legacy setup path can
run up to six concurrently. When a setup job reports a provider
available, setup checks that exact provider with a real request through the
installed daemon; up to three reply checks run at once. A correctly attributed
reply is required to verify a route. While that check runs,
the provider stays out of automatic routing; an explicit request for its source
ID can run the verification probe. Later routes join the same daemon without a
restart. Each tool and source gets one status row in the setup table.

Squire bootstrap is lazy and shared: account-dependent jobs reuse one connection
and one pending sign-in, while eligible anonymous Kilo or OpenCode access can
become usable before bootstrap starts. Their anonymous setup attempts are
prioritized rather than queued behind waiting account jobs. With a coding
harness, setup checks anonymous Kilo, then anonymous OpenCode, before any signup.
No cold-installation timing is promised: npm downloads, native packages and
browser/display prerequisites all affect it.

The default wizard stops foreground provider jobs once one route is verified
and a smoke test passes: one real completion through model `grunt`, routed by
the daemon as your own requests
are. It then finishes the selected coding-tool configuration and bootstraps
Squire for remaining account signups before returning. A bootstrap failure is
reported; those account signups still need a working Squire connection.
It prints `N ready; M more continue in the background (usegrunt status)`,
one plain `→ <tool> on grunt: <launch command>` line for each coding tool it
connected, and `Ready`, and returns. Rows it did not reach show `background`. Setup then
releases its session, and, when background acquisition is enabled, the daemon
starts its existing
[route acquisition pass](router.md#1-greedy-first-pass-driver-cap) for the
remaining signups; `usegrunt status` shows the route being signed up as
connecting. If a verified route never passes the smoke test, setup tries the
other providers and then fails. If none was verified, setup fails. For a
foreground daemon, run `usegrunt serve`.

Jobs that use Squire share one connection, cached credential metadata and reusable
grants. Up to three provider browser operations can run concurrently.
Interactive installers take turns owning the terminal; while the setup table
is live it reads keys in raw mode and ignores them (arrow keys no longer print
`^[OA` into it), and Ctrl+C still stops setup. Provider verification remains individual, and
Squire has no batch-grant API. Shared credentials do not create shared provider
accounts or bypass a provider's verification. Reusing one Google or GitHub
identity does not remove each provider's own sign-in and security requirements.
A new Grunt sign-in to Squire turns on Squire's inbox OTP reading, so signups
that email a verification code or link can finish unattended.
Every signup and account-check goal Grunt sends Squire ends by saying that only
the free plan is wanted and that the drive must never start a purchase, upgrade
or paid trial; Squire's model decides each step from that.
Grunt owns no browser profile. Its signups drive in the machine's shared Trusty
Squire broker using Squire's isolated named profile `grunt` (by default
`~/.trusty-squire/profiles/grunt`, overridable via `TRUSTY_SQUIRE_PROFILE`, with
`TRUSTY_SQUIRE_PROFILE=default` selecting Squire's default
`TRUSTY_SQUIRE_PROFILE_DIR` / `~/.trusty-squire/chrome-profile`): a running
broker is reused, otherwise Squire starts one by its own launch rules. Each Grunt process runs one signup at a time there. A key
the drive captures comes back to Grunt's local vault, never Squire's hosted
vault. Grunt keeps only its Squire account session, in `signup-session.json`;
a `browser-profile` directory left in Grunt's configuration by an earlier
release is no longer used and is not deleted.

#### Local Grunt vault and direct HTTPS

Grunt can also store provider API keys locally in `vault.json` inside `configRoot()`
(`0700` directory, `0600` file, `O_NOFOLLOW`/`O_NONBLOCK`, owner UID check, atomic
temp-file writes) so adapters call each provider's pinned HTTPS origin directly from
the user's machine without routing prompts, source code or tool results through
`trusty-squire-api.fly.dev`.

- Manage stored keys with `usegrunt vault set <provider>` (reads the key from stdin
  or a hidden prompt, never from command arguments), `usegrunt vault list [--json]`
  (metadata only, never prints keys), `usegrunt vault export <provider>` (explicitly
  opts into Trusty Squire passkey export), and `usegrunt vault remove <provider>`.
- Environment overrides use `GRUNT_VAULT_<PROVIDER>_KEY` (for example
  `GRUNT_VAULT_BEATAPI_KEY`). Every local vault key and env override is strictly
  pinned to that provider's allowlisted HTTPS origin(s); optional
  `GRUNT_VAULT_<PROVIDER>_ORIGIN` values outside the allowlist are rejected.
- Trusty Squire remains the browser signup engine. In `@trusty-squire/mcp`,
  `operate_extract` writes captured keys directly into Squire's vault without
  returning plaintext, and raw key export (`fetch_credential`) requires an explicit
  human passkey approval. Default silent `npx usegrunt setup` never calls
  `fetch_credential` or blocks on passkey approval: it uses existing verified local
  vault keys or env overrides when present and Squire egress grants otherwise.
  Passkey-gated export into `vault.json` is strictly opt-in via
  `usegrunt vault export <provider>` (or explicit `exportToVault: true`).
- BeatAPI, Pollinations, Runcrate and Zro bind their free-account verification
  receipts to a SHA-256 fingerprint of the verified credential and never copy raw
  direct keys into provider receipt files. Direct Runcrate local-vault keys are
  verified against Runcrate's vault-pinned billing origin
  (`https://www.runcrate.ai/api/v1/billing/balance`, `auto-recharge`, and
  `payment-methods`, per Runcrate's OpenAPI 3.1 `ApiKeyAuth` spec) plus
  `https://api.runcrate.ai/v1/models` before writing a receipt; unverified vault
  keys are never certified and setup falls back cleanly to Squire. Squire-backed
  Runcrate egress grants (initial or refreshed) verify those same billing
  endpoints through Trusty Squire's `use_credential` proxy without exporting or
  forwarding the raw key, plus `/v1/models` on the egress grant, before writing
  a receipt or probing inference.
  Removing a key with `usegrunt vault remove <provider>` immediately revokes direct
  access, and replacing a key invalidates the prior vault receipt until fresh
  verification succeeds. Existing and refreshed Squire egress grants remain supported
  as a backwards-compatible fallback, and no key or token enters diagnostics, logs,
  terminal output or harness configs.

Setup helpers can cancel one provider without stopping other jobs or the shared
broker. A pending initial browser operation may finish before its owned tab can
be closed; cancelled providers do not continue.

Setup offers the coding tools it finds on PATH before provider jobs start
(an installed Pi is preselected; non-interactive runs connect an installed Pi
only). The default wizard configures its selected harness while preparing a
signup driver or after the smoke test passes; the legacy path applies its
choices after the first verified provider reply. If no
coding tool was initially installed, setup can offer newly available tools after
the provider batch finishes. Declining all tools that were already detected does
not trigger another picker. Each choice adds a
named **grunt** option and keeps your default model and provider:
Pi gets a `grunt` provider in `models.json`; Codex gets its own
`$CODEX_HOME/grunt.config.toml` for `usegrunt codex` (`config.toml` is
not edited); OpenCode gets a `grunt` provider in `opencode.json` (pick it with
`/models`; an `opencode.jsonc` file is left alone) and a separate
`grunt.opencode.json`; Claude Code gets its own `grunt.settings.json` in
`$CLAUDE_CONFIG_DIR` (default `~/.claude`) and `settings.json` is not edited. A changed file is
first copied to `<file>.grunt-backup-<time>`. Each tool is reported connected
only after it answers one real request through grunt. Your defaults never
change; the grunt-owned files are how you opt a session, and its native
subagents, into grunt (see the harness sections below).

OpenCode first tries its free model without an account and requests sign-in only
if that model requires it. Kilo verifies its anonymous free model route
without a sharing question; it needs no account, API key or signup.
Squire handles supported verification automatically. A signup that requires the
person is skipped without a browser handoff or confirmation question.
Dropped signups include Squire's question, confidence and reason when available.
Provider refusals include Squire's refusal reason; stopped pages with no controls
also include the page's own message. These details are redacted before reporting;
secret-describing fragments may be omitted. Statuses clipped in the setup table
are printed in full below the final table.
Runcrate reports the actual setup failure instead of assuming a GitHub-age issue.
An uncertain result with a captured key proceeds to a local test request;
missing or failing access is skipped. Existing accounts are reused; no extra
Google accounts are created.

Zro, Token Harbor and Runcrate setup tries matching vaulted keys, newest entries
first, with one chat request per grant until one answers, without opening the
provider site. Failed candidates do not prevent trying the remaining keys;
cancellation stops selection. If none answers, Squire opens the site only when
no key is saved or all candidates were rejected with HTTP 401 or 403. An
inconclusive failure, such as a timeout or quota error, stops setup instead of
provisioning access. In the browser, Squire captures an existing key where the
site shows one and creates a key only otherwise. After capture, setup repeats
the vault selection. A newly written grant that does not answer is removed.

Zro setup prefers Google login through Squire. In the browser, Squire confirms
the Free plan, no paid subscription or purchased usage-pack balance, and no
saved payment method. The private `zro.json` file records the setup; repeat
setup can reuse a grant that still answers. Zro uses the same model ID for free
and paid access, so an external account upgrade can change billing; grunt never
upgrades the account.

Signup and onboarding accept provider Terms of Service and optional consents by
default, including sharing, training, retention, memory, observability, marketing
and cookies. Grunt keeps signup on the free account and stops if a control also
selects a paid plan, payment, upgrade, billing change or another account.
Provider policy receipts record the install wizard's choices. Setup and routing
use the current policy and continue if a receipt is missing or stale.
`GRUNT_SETUP_NO_DATA_SHARING=1` keeps sources with explicit or material policies
off. Provider-specific disclosures are documented below and in
`src/local/data-sharing.ts`.

Run `npx usegrunt add <provider>` to connect or repair one supported source by
its ID. See the [local vault](#local-grunt-vault-and-direct-https) for key setup
and the [registry formats](#sources-and-app-sessions) for adapter configuration.

For Aperture, CrowLLM, Darus, Kenari, 100milionseek, Numes, Fikra and
Openference, multiple matching vault entries are tried in order. Setup saves the
first grant that passes the provider's free-access check; a failed candidate
does not prevent checking the next, while cancellation stops selection.


Token Harbor uses `deepseek-v4.1-flash:free`; its weekly allowance is shared across its free models.

<a id="kilo-free-models"></a>

Kilo uses `particle-ai/particle-1:free`, post-trained from DeepSeek V4.1 Flash,
with a listed 1M-token context, image input support, and native function calls.
It calls the public `https://ai-gateway.kilo.ai/api/v1` endpoint without an
account or API key (or a vaulted Kilo key at `/api/gateway/chat/completions`
when configured). Before inference, Grunt checks that the exact catalog entry is
free (`isFree: true`, zero prompt/completion/other pricing), has at least 128K
context, and supports `tools` and `max_tokens`. It accepts only that exact
returned model with zero reported inference cost (`cost: 0` and zero
`cost_details`) and valid correlated function calls. Router aliases such as
`kilo-auto/free` and `openrouter/free` are never used. The separate Reflection
Beam route remains retired.

CrowLLM is available as an optional local source through `npx usegrunt add crowllm`.
It is outside the default registry while context capacity and live tools remain
unverified. Setup reuses the person's Squire key named **Grunt Free** and
verifies the exact `glm-5.3-flash:free` entry in CrowLLM's pricing API. Each dispatch checks token
validity and requires zero input, output and per-request price. A missing,
changed or unavailable price blocks inference. The source uses normal Grunt
cooldowns and fallback. The account's welcome credit is separate from this route.
Free capacity and request limits are unpublished. See the
[CrowLLM free model](https://crowllm.com/models/glm-5.3-flash:free).

### IFM K2 Horizon experimental source

IFM (MBZUAI's Institute of Foundation Models) serves `IFM/K2-Horizon-375B-A23B` at `https://api.ifm.ai/v1`, an
OpenAI-compatible API. Opt in locally with `npx usegrunt add ifm` or `GRUNT_OPT_IN_SOURCES=ifm` and send
explicit requests with `model: "ifm"`. After opt-in, the qualified route is also eligible for automatic routing.
You create the account and key yourself, store the key in Trusty Squire as service `ifm`, label `Grunt Free`,
host `api.ifm.ai`, and Grunt connects it through a scoped grant.

What is established and what is not, as of November 25, 2026:

- Documented by IFM: a 524,288-token context, 10 million prompt plus completion tokens per key per day resetting at
  00:00 UTC, HTTP 429 with `Retry-After` past the cap, OpenAI-style function tools, and `reasoning_content` that must be
  replayed on later turns. [IFM model catalog](https://docs.ifm.ai/docs/model-catalog.md) · [API limits](https://docs.ifm.ai/docs/limits.md)
- Observed with a key the owner supplied, through the adapter and a Squire egress grant: a 200 reply with the exact
  model, a native tool call, a tool loop that accepted replayed reasoning, a needle plus tool call retrieved at 145,396
  prompt tokens (6.3 s wall) and a needle retrieved at 205,019 prompt tokens (10.5 s wall). Both large requests were
  routed to Cerebras. That clears the 200,000-token floor for the Cerebras route only: requests are also served by
  Nebius and AWS, and nothing above 4K tokens was sent to them, so a request routed there may behave differently.
  524,288 is IFM's catalog figure, not a tested claim.
- Unverified: price and whether the key stays free (IFM's docs never say; its platform and legal pages sit behind human
  verification and Grunt does not bypass it), terms for coding-agent use, retention, staff review and training. The only
  linked privacy policy covers MBZUAI website data. Live rate-limit headers disagree with the documentation: every route
  reports a request guard of 2 with a 1 s reset and a 30M-token counter that fell by about the tokens used (the
  documentation says 10M a day and calls it informational); only Cerebras-routed replies add -day, -hour and -minute
  counters (34.56B tokens a day), which describe that host's account, not this key, and are ignored. Reasoning counts
  against the output budget: a 6,000-token budget on a small coding task was spent entirely on reasoning and returned an
  empty length-limited reply, while the same task finished in 813 tokens on a retry, so give coding turns a generous budget.

**Qualification as of December 26, 2026**

- An attested `coding-v1` recheck through the installed Grunt adapter passed all three native tool tasks in 12 turns
  under the default 30-second per-turn limit. The earlier attempt encountered HTTP 503. The recheck used the exact
  hosted model and a consistent adapter fingerprint. Grunt records the one-time competency score of 1 for the IFM
  route only. The model family remains unscored for other routes.

- IFM's Terminal-Bench 2.1 self-report is 66.9% after its integrity audit adjusted the original 70.2%.
  The adjusted result falls below Grunt's 67.07% cutoff against the 90.6% reference for that benchmark version.
  [IFM benchmark audit](https://ifm.ai/blog/k2/) · [DeepSeek V4.1 Flash model card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash)
- Artificial Analysis reports 71.9% on 2.1 and 1.5% on both 4.0 and 4.1 for this exact model. Its 4.1 evaluation
  uses mini-swe-agent and three repeats across all 66 tasks. DeepSeek V4.1 Flash 1017 scores 32.3% in that evaluation,
  yielding a 23.91% cutoff under Grunt's relative rule. The 1.5% result also falls below the bundled 28.5% cutoff based on
  DeepSeek V4.1 Flash 1017's official 38.5% result with Claude Code. The official board has no entry for this model.
  [K2 Horizon results](https://artificialanalysis.ai/models/k2-horizon-375b-a23b) · [DeepSeek 1017 results](https://artificialanalysis.ai/models/deepseek-v4-1-flash-1017) · [Evaluation method](https://artificialanalysis.ai/methodology/intelligence-benchmarking#terminal-bench-v4-1) · [Official 4.1 leaderboard](https://hub.harborframework.com/orgs/terminal-bench/datasets/terminal-bench/6/leaderboard?leaderboard=4-1-0)

Grunt applies the existing served-context, opt-in, data-sharing and charge checks. A broader family score
requires evidence against the existing coding benchmark cutoff.

Setup accepts IFM's current data-sharing policy by default. The setup opt-out
keeps the route off. Grunt sends only the exact model, spaces request starts to the observed guard of two per second (it queues the
rest briefly; untested above two in flight), clamps your
output budget to the model's documented context and catalog output limits (passing omitted budgets through uncapped), stops on HTTP 402 or any reported charge, reads `Retry-After` and the
documented daily counter on 429 (a bare 429 gets a 30-second local back-off, not an inferred reset), reports a reply cut off by its budget as length-limited, and
replays each reply's reasoning verbatim on the matching assistant turn from process memory. History that another
source produced has no remembered reasoning, and IFM's gateway answers HTTP 422 to an assistant turn that has text and
no thinking field (checked on synthetic requests: a tool-call turn with empty text passes, a plain text turn fails, and
the refusal comes before any host is chosen). Every assistant turn therefore carries `reasoning_content`, the empty
string when nothing is remembered, which IFM documents as valid. Replies are streamed upstream with usage. Grunt applies the global provider acceptance and silence windows.
Reasoning deltas keep the upstream connection alive. A valid completion still needs usable output,
the exact model on every chunk, a finish reason, a closing marker and usage with no
charge. HTTP 400, 413 and 422 are request-shape refusals, not
provider health: no cooldown or retirement, and the task moves to another source. Tool schemas whose `required` names
the host's template cannot find in `properties` (for example when `allOf` supplies them) are sent without those names;
the model's calls are still checked against the original schema.

### Cloudflare Workers AI Gemma 4 source

The `cloudflare` adapter pins `@cf/google/gemma-4-26b-a4b-it` on the user's own
Cloudflare account and lists a 256,000-token context. The route supports text,
images and native function calls. For a named tool choice, Grunt sends only
that function in Workers AI's required mode.

Setup takes no browser step. Save a Cloudflare API token with Workers AI access
in the local Grunt vault with `usegrunt vault set cloudflare` (or set
`GRUNT_VAULT_CLOUDFLARE_KEY`). Setup uses the account IDs that token lists. A token
scoped only to Workers AI lists none, so name the account with
`GRUNT_CLOUDFLARE_ACCOUNT_ID`. Setup then checks that the pinned model is in that
account's Workers AI catalog, a metadata read that spends no Neurons. The private
`cloudflare.json` receipt keeps only the account ID; the token stays in the vault.
Requests go to `/client/v4/accounts/<account>/ai/v1/chat/completions`. A reply that
names another model is rejected.

Workers Free includes 10,000 Neurons a day per account, reset at 00:00 UTC.
After it is used, Workers AI answers HTTP 429 code 3036, and Grunt rests the route
until the reset. A short image call used about 7 Neurons. **Known limit:**
Grunt does not check the account plan. The available tokens cannot read
subscriptions. On Workers Free the allocation is a hard stop. On Workers Paid,
usage past it is billed to the account. Cloudflare says it does not train on
Workers AI content and keeps it only as long as needed to answer. The owner's
Cloudflare Qwen exclusion still applies; this route is Gemma only.

[Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/),
[data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/).

### Darus daily free source

Owner qualification on November 20, 2026 passed an attributed Grunt reply, a native function call and a cold request with 201,095 input tokens. This measures usable input on the tested route; its maximum context is not published.

Squire reuses an existing scoped Darus key or signs up one ordinary Free account.
An existing account whose password is unknown is recovered through Darus's own
email password reset, never registered again.
The adapter pins `gtw/deepseek-deepseek-v4.1-flash-gatewayai-FREE` and checks the live free-model
catalog and `/v1/tpd` on `https://gtw.ai.id` before every dispatch. The Free tier advertises
10 million provider-metered TPD tokens daily, 25 requests/minute and one
concurrent request. Its reset is 07:00 WIB, or 00:00 UTC. These are provider
accounting units, not a promise about physical model tokens or live capacity.

`Simpan Saldo` / Protect Balance must remain on. Grunt refuses missing, changed
or inconsistent entitlement metadata, checks a conservative remaining request
budget, and waits until the next UTC reset after daily exhaustion. It never
claims check-in or referral rewards, changes to a paid model, or continues
through a wallet. Unexpected model identity or a model-failover response header
is rejected. Retention, training and review guarantees remain unknown; see
`src/local/data-sharing.ts` for the source-specific disclosure. Grunt requests complete JSON responses,
as in the provider’s OpenAI SDK quickstart, with native function calls and usage.

If Grunt has a key scoped to the former gateway, run `npx usegrunt add darus`
to verify access on GatewayAI. For a direct local key, use `npx usegrunt vault set darus`.
To use a GatewayAI key from the environment, set `GRUNT_VAULT_DARUS_KEY` and
`GRUNT_VAULT_DARUS_ORIGIN=https://gtw.ai.id`.

[GatewayAI API documentation](https://gtw.ai.id/dokumentasi).

### Aperture daily free source

Owner qualification on November 20, 2026 passed an attributed Grunt reply, a native function call and a cold request with 201,076 input tokens. The provider publishes request quotas, not a fixed daily token budget.

Aperture selects dynamically from its live zero-priced `/api/v1/models` catalog
by model score (currently `particle-ai/particle-1:free`, 1M context, after
earlier `baidu/ernie-5.5-flash-preview:free` and
`nvidia/nemotron-3.5-lightning:free` entries). Squire reuses the user's scoped
key or completes one ordinary Free account signup with sealed email/password
inputs. After login, the Dashboard control on `/chat.html` exposes the key for
direct vault capture. Squire must complete any verification requested by the
account.

Before every request Grunt verifies `valid: true` and `plan: free` at `/auth/me`,
then checks the exact model at `/api/v1/models` for zero prompt, completion and
other published prices, adequate context, tools and no expiry. It sends native
JSON function definitions to `/api/v1/chat/completions` and rejects a different
response model or malformed/truncated function arguments. There is no paid model
or BYOK fallback. Account and model metadata are bounded and never logged as
raw response bodies.

The published Free limits are 200 requests/day and 20/minute, resetting at
00:00 UTC. The named `daily_quota_exceeded` error uses an explicit reported
reset when present, otherwise the documented UTC cadence. Generic or upstream
429s retain their explicit retry signals and do not imply daily exhaustion.
Token-per-minute and concurrency limits are unpublished. Content passes through
Aperture, OpenRouter and the selected model provider; upstream retention,
review and training guarantees are unverified. The source-specific policy
belongs to Aperture independently of Kenari, which also offered the ERNIE
checkpoint.
See [Aperture's API documentation](https://www.aperture-ai.run/developers/docs.html)
and [privacy policy](https://www.aperture-ai.run/privacy.html).

## Temporary free sources

Fikra and Openference qualified for automatic onboarding through Squire.
They passed real Grunt text replies, native function calls and cold-context tests
with 201,098 and 201,139 input tokens respectively. Each promotion is limited to
its verified window. Fikra is retired after its window ended. Use
`npx usegrunt add openference` to resume Openference setup during its offer.

Squire reuses service-scoped credentials named **Grunt Free**, including its
normal provider-domain host defaults. Grunt only sends requests to the fixed
API host or its Squire proxy. Setup records source-specific data-sharing approval,
uses configured verification tools, and skips the provider if an approval cannot
be completed. It never adds billing, paid plans or top-ups. Model restrictions,
when offered, should allow only the exact free alias; paid BYOK stays off.
See the [router guide](router.md#1-greedy-first-pass-driver-cap) for background
account acquisition controls. Grant files have mode 0600.

| Source | Exact model | Expiry and checks |
| --- | --- | --- |
| Fikra | `deepseek-v4-1-flash-economy-free` | Zero input/output price, at least 204,096 catalog context, a fresh active gate, and remaining shared dollar/token budgets before dispatch. The earlier live expiry wins; the gate reported November 23 UTC on November 20 despite the page saying November 25. A hard November 25 cutoff prevents extensions without review. Setup saves a grant only after this live check passes. |
| Openference | `DeepSeek-V4.1-Flash-1017-Free` | Exact free flag, zero prompt/output/cache prices and quota multiplier, native tools, at least 204,096 catalog context, and expiry after December 31, 2026 UTC. Upstream SSE supplies usage and native tool fragments. |

Fikra advertises 1,000 requests/minute and 100,000/day with no token cap on the
free alias; its shared promotion can close earlier. Openference does not publish
the numeric daily allowance. Its 429 reset metadata enters normal cooldown
tracking. Both use ordinary Grunt failover, including for intermittent upstream
errors observed during Openference qualification. Neither retries a paid model.

Openference requires an active plan or a credit balance on file to call the free
alias. An account without either receives HTTP 402. The free alias consumes
neither subscription allowance nor paid credits. Grunt uses the on-demand path
required by its unattended-workload terms, at verified zero catalog rates,
with Grunt's own client identity. Subscription quotas and paid BYOK are not used.
Automatic selection and staggered maintenance can use temporary routes
while their guards pass.

Primary sources: [Fikra free offer](https://fikraapi.co.ke/free-deepseek-api),
[Fikra live gate](https://fikraapi.co.ke/free-deepseek-api/status.json),
[Openference free offer](https://openference.com/free-ai-api), and
[Openference terms](https://openference.com/terms-of-service).

The additional experimental routes have these requirements:

| Source | Selected route | Free-account requirements and allowance |
| --- | --- | --- |
| Runcrate | `deepseek-ai/DeepSeek-V4.1-Flash` | GitHub login with an account at least 30 days old; no paid balance, payment method or automatic top-ups. Its recurring weekly allowance is not quantified. |
| Mistral Vibe Free | Native CLI alias `zai-glm-5-3-flash`, wire model `zai-glm-5-3-flash-vibe-free` | Free plan with a $10 monthly Vibe Code allowance; no card, purchased credits or pay-as-you-go. This is native coding allowance, not ordinary Mistral API credit. |
| LiveKit | `deepseek-ai/deepseek-v4.1-flash` | Build plan at $0 per month, no card, and one free project. The documented $2.50 monthly included inference allowance resets at the start of each calendar month and has a hard stop; no paid fallback. |
| BeatAPI | `deepseek-v4.1-flash-free` | Personal Google login through Squire; no paid funds, card, subscription or automatic recharge. One successful request per minute. The ordinary one-time $2 welcome credit is separate from this continuous free route and is not spent by it. No numeric daily or token-per-minute limit is promised. |
| Pollinations | `community/morriszdweck/glm-5.3-flash-free` | Google login through Squire, a hard numeric zero-budget key with Quest Pollen Only enabled, usage-only account permissions, and a positive unused Quest balance. No paid funds or billing. Community availability is best effort, with no promised daily quota or fixed reset. |
| Perch | Native `deepseek-flash-starter` | Active Starter plan with 20,000 Perch Tokens per month and no surprise overages. Setup enables the Starter Data Program, Use memory and Learn new memories. Keep the account on Starter. |
| Nous | `qwen/qwen4-max:free` | Nous Portal Free plan and one Hermes device approval. Checks that the Free plan and zero-priced model are still available before sending an inference request. |
| Kenari | `ernie-5-5-flash-preview:free` | Free Google sign-in through Squire. Kenari lists 50 successful free-model requests per day and five requests per minute for new accounts. Limits are per account and can change. [Kenari free-model limits](https://kenari.id/en/docs/free-models) |
| Numes | `deepseek/deepseek-v4.1-flash:free`, `z-ai/glm-5.3-flash:free` | Free Google sign-in through Squire and a dedicated inference key with a $0 spending cap. Free capacity can vary, with no guaranteed fixed allowance. [Numes free routes](https://numes.ai/docs/models#free-models) |

For Nous, setup records its current data policy automatically. Squire handles
the Hermes device login without displaying its link or code. If it cannot
complete approval, Nous is skipped. A fresh login requires foreground setup;
background acquisition can only reuse a valid Hermes profile.
Grunt uses an installed official Hermes
Agent or installs a pinned Hermes copy in its private configuration directory
using Git and uv.
Hermes keeps and refreshes its own OAuth credentials in a dedicated profile.
Grunt connects to the official subscription proxy over a private local socket.
Use `npx usegrunt add nous` to connect Nous separately or repeat device approval.
`GRUNT_HERMES_ROOT` selects an existing official Hermes installation by absolute
path. Grunt skips Nous if it cannot confirm the Free plan, zero paid balances,
and zero prices for the pinned model.

For Kenari, setup records data sharing automatically. Squire handles supported
verification; see the [signup verification rules](#free-api-and-account-setup).
Squire reuses the dedicated Grunt Free
key scoped to `kenari.id`, or creates one when needed. Use
`npx usegrunt add kenari` to connect it separately or resume setup. Grunt
checks that the exact ERNIE route is still free and supports native tool calls.
When that route is rate-limited, automatic routing can continue on another
free source.

For Numes, setup records data sharing automatically. Let Squire
connect your Google account. Use `npx usegrunt add numes` to connect it separately
or refresh setup to enable the DeepSeek disclosure. Grunt checks the key's $0
cap before each request. It prefers DeepSeek when the approved Amazee endpoint
is listed at zero cost and uses GLM when that endpoint is unavailable. Grunt
checks the returned model and $0 charge. On a rate limit, automatic routing can
continue on another free source.

Runcrate keys are captured into Squire. Setup stops if an account
fails the free-account checks; it does not remove billing, switch identities or
buy credits. Mistral setup installs
the pinned native Vibe CLI (`3.1.2`) privately and uses its own browser pairing, credential storage
and isolated configuration under grunt's `mistral-vibe` directory. It needs
`uv` or Python 3.12 or later. A general `MISTRAL_API_KEY` from the shell cannot
replace that native login. Its free-plan receipt expires after 30 days and setup
rechecks it. These checks record account state; keep billing disabled afterward.

LiveKit setup uses the personal Google identity already connected to Squire and
reuses or creates one owned free `grunt-free` project. It automatically installs
the official `lk` CLI version `2.19.4` under grunt's private `livekit` directory,
with pinned archive checksums for Linux and macOS on x64 or arm64. Squire completes
the ordinary CLI browser pairing; no rooms or agent hosting are needed.
`usegrunt add livekit` runs the same setup for an existing installation.

The official CLI retains its credentials in `~/.livekit/cli-config.yaml` with
mode `0600`, in a private directory. Grunt checks file metadata without reading
the native API secrets or requesting a raw vault secret. Each request uses the
verified project's explicit selector and an empty project configuration in a
private working directory. The CLI creates a ten-minute inference-only JWT that
stays in backend memory. Requests go only to
`https://agent-gateway.livekit.cloud/v1` with the fixed DeepSeek model; quota
exhaustion can hand off to another eligible free source, never a paid fallback.

LiveKit's private `livekit/free-build.json` receipt records the verified Build
project and billing state for up to 30 days. Missing or expired verification
requires a fresh browser check through setup. The observed dashboard showed Build,
a $0 next invoice and no payment method, but did not expose remaining inference
credit. The $2.50 figure is the documented monthly allowance, not a measured
remaining balance. Keep the account on Build: an external billing upgrade can
invalidate the free-account assumptions recorded by setup.
Grunt's LiveKit qualification passed a short prompt, a tool call and a
210,077-token context check.

BeatAPI setup uses the person's existing Google or GitHub account through
Squire and restricts the Grunt-owned key to the free DeepSeek V4.1 Flash and
GLM 5.3 Flash routes. Both accept native function definitions and correlated
tool results. On the canonical catalog route, BeatAPI dynamically selects the
highest-scoring eligible free model from the live catalog (falling back to the
next highest-scoring offer on HTTP 404/410) rather than alternating away from
its top-scoring model. An existing DeepSeek-only verification still works. Run
`npx usegrunt@latest add beatapi` to enable both when GLM is available on the
account.
Grunt checks nonbillable account metadata before and after inference. Settled
credits must remain zero and the wallet balance must match the verified zero or signup-credit
baseline. A changed balance stops routing for repair with `usegrunt add beatapi`.
Both models share one successful request per minute. Grunt can immediately use
another eligible source during BeatAPI's cooldown. Grunt enforces this pacing
itself, so it is reported as `local_pacing` (or `local_busy` while a request is
running) rather than as provider quota. Perch's one-request guard is reported as
`local_busy`. The request log, `usegrunt observe`, status, route skips and the
daemon log name the local reason, routing still moves on to another source, and
`Retry-After` is kept. When every eligible route is held this way, the API answers
HTTP 429 with the local wait as `Retry-After` and says the limit is local. Qualification observed
210,081 input tokens on DeepSeek and 201,679 on GLM. A small GLM tool call
took about 86 seconds.

Pollinations setup captures a Grunt-owned key directly into Squire with a budget
of exactly numeric `0`; blank or unlimited budgets are rejected. Quest Pollen
Only must be enabled, with only the `usage` account permission. An individual
model allowlist is used when the normal dashboard offers it; runtime always
pins the one vetted community route. The source rechecks key validity and expiry,
budget, permissions, balance and the route's zero-price catalog entry before
inference. An explicit one-candidate request prevents provider fallback, and
the response must identify both the requested community route and
`poe/GLM-5.3-Flash-T`. This route serves text-only requests.

The ordinary first-key reward of 0.25 Quest Pollen supplies the positive balance
required for access. The zero-priced community route leaves it unused; it does
not require ongoing earning or purchases while that balance remains positive.
Under the current terms, the wallet expires after twelve consecutive months of
inactivity, with API requests or sign-in resetting the clock. This is a one-time
reward supporting a currently free route, not a recurring credit grant or a
permanent availability guarantee. A depleted or expired allowance leaves the
source unavailable. Rerun `usegrunt add pollinations` to repair access through
the ordinary signup flow.

Grunt stores these sources' private Squire egress grants and verification receipts
in `beatapi.json` and `pollinations.json`; their provider keys stay in Squire.
Verification receipts expire after 30 days. Failed BeatAPI setup preserves its
earlier receipt until fresh verification succeeds. Neither setup displays or
stores a plaintext provider key in grunt's files, harness configuration or logs.

Perch uses the pinned official `perchai-cli` `2.4.132`, a private native login and
the active Starter plan. A placeholder Starter label before activation is
insufficient; setup uses the ordinary free activation flow when needed. The
allowance is 20,000 Perch Tokens per month, in provider plan units, with no surprise
overages. Setup accepts the optional Starter Data Program and uses the official CLI
to enable Use memory and Learn new memories. A 30-day receipt binds the free plan
to the native account identity. Routing checks that identity, and the plan receipt
from earlier installations remains valid until it expires.

The Perch backend pins `deepseek-flash-starter`, the official
`DeepSeek V4.1 Flash 1017 (Starter)` option and its corresponding DeepSeek model
identifier. These are aliases for the same provider-selected route, rather than
independent physical-model attestation. The route serves text-only requests in a
private, checked context with native actions disabled. Owned
PTY/process cleanup runs on completion, cancellation and timeout. Perch
is a backend source: Pi, Codex, OpenCode and Claude Code remain the frontend choices.
Existing installations can run `usegrunt add perch` to
perform the same signup and native eligibility checks.

Both native backends validate returned output and reported usage against a local
budget of at most 4,096 tokens, with bounded output bytes and a process lifetime
of at most 175 seconds. Neither CLI offers a hard upstream output-token cap:
generation and free-allowance use can exceed that local acceptance budget before
grunt rejects a completion.

Provider data policies: Token Harbor permits
retention, staff review and upstream training. Runcrate's upstream retention and
training guarantees are unestablished. Free Mistral Vibe prompts and code may be used
for improvement, with no established zero-retention guarantee.
For [BeatAPI](https://beatapi.io/privacy-policy), prompts may be retained for
operations and processed upstream. It states private content is not used for
training without separate notice and consent where required; upstream guarantees
remain unestablished. [Pollinations](https://pollinations.ai/privacy) sends context
through its OSAII community operator and Poe/Together processing, whose retention,
staff review and training guarantees are unestablished. Setup enables both by default and records the current policies.
[Perch](https://www.perchai.app/privacy#starter-data-program)
processes task and tool context for service delivery, security, debugging and
metering even with the optional Data Program off. Retention, review limits and
zero-retention coverage have not been independently verified. Setup enables both by default and records their current policies.

NVIDIA remains an optional integration and is not in the bundled default pool while account verification is unvetted. Cloudflare Qwen is excluded from the pool by the owner's choice; the Cloudflare route serves Gemma 4 only.

Before making changes, setup checks Node and the user service manager.
A missing prerequisite prints its install or repair step and stops.
Coding harnesses such as Pi are optional; setup can install the service before
you install a harness.

Vault reuse and browser capture follow the
[signup verification rules](#free-api-and-account-setup).
An incomplete or refused service is reported while other service jobs finish.
Zro, Token Harbor and Runcrate keep private grants in `zro.json`,
`tokenharbor.json` and `runcrate.json` and call
`/v1/chat/completions` directly. Their upstream keys stay in Squire, scoped to
`zro.moonmath.ai`, `tokenharbor.ai` and `api.runcrate.ai`.
Kenari keeps a private Squire grant in `kenari.json`. Its upstream key stays in
Squire with `kenari.id` as its first allowed host; additional hosts are accepted.
NVIDIA keeps its optional grant in the private `nvidia.json` file and calls the grant's
`/v1/chat/completions` endpoint directly. Its upstream key stays in Squire,
scoped to `integrate.api.nvidia.com`; no other backend can answer its requests.
API-provider keys stay in Squire; no provider reveal approval is requested.
Mistral Vibe, LiveKit, Perch and Nous use native clients that own their
local credential exchanges and storage.
Use `usegrunt add <provider>` to set up a supported provider.

If verification, routing or a signup drive detects a provider account ban,
Grunt records it in `refused-providers/<provider>.json` in its configuration
directory. A signup drive also reads a ban from a page error code (for example
`/login?error=account_suspended`), including on pages the fallback operator
observes, and ends the drive there. Setup and
routing skip that account across restarts. Run `usegrunt add <provider> --force`
after the provider restores access to clear the refusal and retry.

When the first account-dependent job needs Squire and no session exists, setup
runs Squire's own connect installer with the OpenCode target. Parallel jobs share
that pending bootstrap rather than starting duplicate installers. Its supported
child-only `OPENCODE_CONFIG` override points to the private
`squire-opencode.json` in Grunt's configuration directory, separating bootstrap
configuration from the user's coding-tool config and provider grant file. Squire manages
login and its broker service. An existing
session with an unavailable broker reports the connection error for repair.
Setup does not pair with Beeline or create agents or Rooms.

Grunt state lives under `GRUNT_CONFIG_DIR`, otherwise `$XDG_CONFIG_HOME/grunt`
or `~/.config/grunt` on Linux and macOS, and `%LOCALAPPDATA%\grunt` on Windows.
Setup and update do not fall back to pre-rename configuration directories;
operators migrating an older installation must update its service unit to the
Grunt identity with `GRUNT_*` settings and either move its state to the default
Grunt directory or set the same `GRUNT_CONFIG_DIR` for both the service and CLI
before running this release. Keep the selected directory across service restarts.

Setup offers the bundled pool and records enabled providers in
`installed-sources.json`. It copies the daemon and registry to a runtime
outside the npx cache. On Linux, the `grunt.service` user unit
restarts after a crash. Setup attempts to enable lingering so the service starts
at boot and survives logout. If that fails, run `loginctl enable-linger` as the
installing user. On macOS, the `ai.grunt.service` LaunchAgent starts at login
and restarts after a crash. On Windows, a limited Scheduled Task starts the
daemon in the installing user's session at sign-in. Setup and update only
manage the Grunt service identity (`grunt.service` on Linux, `ai.grunt.service`
on macOS, and the Grunt Scheduled Task on Windows) and do not migrate earlier
service units automatically.

In the ready-first flow, providers join the installed runtime as their checks
finish. Setup preserves other Pi providers. `PI_CODING_AGENT_DIR` selects a
nondefault Pi agent directory.

`GRUNT_SETUP_NO_HUMAN=1` stops before Squire
onboarding if its own sign-in would need the person.

The installed command is `usegrunt`. In 0.6.6, production adapters passed real
Grunt prompt, function-tool,
correlated-result and large-context checks: BeatAPI at 210,090 input tokens,
Pollinations at 210,223 without fallback, Kilo Particle at 210,165 anonymously
with zero reported cost, and Clixad at 210,321 with free/zero-charge metadata and
zero account balance before and after. Perch's actual production source passed
all four probes, including a context with 226,316 input tokens and 101 output
tokens. Its 153 focused source/helper tests and independent review passed.
After these probes, Starter showed 19,726 of 20,000 PT remaining, with the Data
Program and both memory switches off; this is an observed account snapshot,
not a promised remaining balance for another user.
The packaged Clixad setup helper installed its pinned private CLI, reused existing
native authentication, passed the background probe and returned a production
hello with 252 input and 63 output tokens. The reviewed Kilo candidate was also
verified on Chad at port 8792. These checks do not claim a separate blank-machine
onboarding run.
Perch's packaged onboarding required operator assistance in the browser. The
official native Google pairing, matching identity and memory-off checks completed;
this does not establish unattended fresh signup. Later account views disagreed
on the included quota. Grunt records the vetted 20,000 PT recurring floor and does
not promise the larger displayed amount or count signup bonuses as recurring.
The final 0.6.6 runtime on Chad returned correctly attributed replies through all
eleven automatic sources and rejected both retired source IDs. A subsequent
restart kept all eleven available without changing the saved access receipts or
opening verification handoffs. The release passed 954 local tests, lint,
TypeScript checks and a clean build; public GitHub Actions CI repeats the checks.
Ordinary npm releases remain manual; the authorized operator scout
can merge and publish qualified provider additions through its guarded pipeline.
The scouting guide lives in the private operator repository. Public CI runs
the validation workflow; publication workflows remain separately
controlled.

### OpenCode app driver

Select `opencode` as the Grunt model. Grunt runs the OpenCode app in an
isolated ACP session. OpenCode connects directly to Zen using its existing
Zen login or a saved Grunt OpenCode grant. It loads staged project
instructions from the session workspace.

Grunt delivers client tools over MCP and resumes the same OpenCode session
when the client returns matching results. Codex function tools and freeform
tools retain their Responses format. If Codex advertises its provider-hosted
web search, set `web_search = "disabled"` for this local provider so Codex
sends tools it can run itself.

The OpenCode pool prefers `deepseek-v4.1-flash-free` and then `big-pickle`.
`GRUNT_OPENCODE_MODEL` selects one listed model. Grunt checks the live catalog
for a zero-price offer before prompting the app. A reported free usage limit
cools down the route. CLI signup driver selection and failure handling follow
the [router rules](router.md#1-greedy-first-pass-driver-cap).

[OpenCode's free models](https://opencode.ai/docs/zen) may be free only for a
limited time, and some retain prompts for training.
Do not send confidential data through these free routes.

### opencode

Tested with opencode 1.19.5 (Grunt's `opencode` source above is a different
thing: it drives OpenCode as a worker). Setup adds this provider to your
`opencode.json` without touching your default `model`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "grunt": {
      "name": "grunt",
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://127.0.0.1:8788/v1", "apiKey": "local" },
      "models": { "grunt": { "name": "grunt", "tool_call": true, "limit": { "context": 128000, "output": 8192 } } }
    }
  }
}
```

`tool_call` is required for agentic use. Pick it with `/models`, or run
`opencode -m grunt/grunt`. To use grunt for the whole session including
subagents, add the model lines below, or let setup's `grunt.opencode.json`
(next to your `opencode.json`) do it per launch:

```json
{ "model": "grunt/grunt", "small_model": "grunt/grunt" }
```

```sh
OPENCODE_CONFIG=~/.config/opencode/grunt.opencode.json opencode
```

OpenCode merges that file over your normal configuration, so the defaults
return when you launch without it. Subagents started with the `task` tool
inherit the session model, and `small_model` covers titles and summaries.
A project `opencode.json` still overrides both. The [provider docs for this config format](https://docs.dev.opencode.ai/docs/providers/)
use `provider`, `npm`, and `options`. Newer native configs in the
[current docs](https://opencode.ai/docs/providers/) use `providers`,
`package: "@opencode/ai/providers/openai-compatible"`, and `settings` instead.

### pi

Add this provider to `~/.pi/agent/models.json` (tested with pi 0.99.1):

```json
{
  "providers": {
    "grunt": {
      "baseUrl": "http://127.0.0.1:8788/v1",
      "api": "openai-completions",
      "apiKey": "local",
      "models": [{
        "id": "grunt", "name": "grunt", "reasoning": true, "input": ["text"],
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
        "contextWindow": 262144, "maxTokens": 65536
      }]
    }
  }
}
```

Run `pi --provider grunt --model grunt`. Pi stays supported as a single-agent
harness: it has no native subagents and Grunt no longer adds workers, so it runs
one session at a time (see [parallel work](#parallel-work)). See [pi's model configuration](https://pi.dev/docs/latest/models-configuration).

The managed Pi profile uses a 262,144-token working context, a 65,536-token
default output ceiling (clamped per route against each provider's live context
and output limits), and scoped
`settings.json` compaction (`compaction.modelOverrides["grunt/grunt"] = { reserveTokens: 65536, keepRecentTokens: 28672 }`)
plus default zero-retry settings (`retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } }`
when no operator `retry` block exists) to compact conversation history before
exhausting route budgets while keeping headroom for multi-tool sessions. This
local setting does not reduce a provider's native context capacity or change
the provider qualification floor. Setup and update refresh the output budget
(migrating managed 4,096, 8,192, 12,288 and 16,384 budgets to 65,536 while
preserving custom values) and scoped settings on Grunt-managed profiles. Update matches the daemon's
loopback endpoint. The working-context migration targets the former 36,864,
65,536, 128,000 and 131,072 settings and preserves other user-adjusted contexts. For an
explicit managed setup/update, `GRUNT_WORKING_CONTEXT_TOKENS` accepts integers from 32,768 to
262,144. Working contexts from 131,072 to 262,143 use a 32,768-token reserve
and keep 28,672 recent tokens. Smaller contexts use a 16,384-token reserve
and keep 14,336 recent tokens.

On `grunt/grunt`, the extension limits un-ranged reads to 400 lines or 20 KiB
and bash output to 8 KiB. Parallel calls share a preview budget, and recent
batches share a rolling allowance that includes displayed receipts and spill
references. Clipped results link to private temporary files when saving
succeeds. Tight batches can use compact receipt banners and a shared spill
index that maps tool call IDs to files. Read spills capture the requested file
range before Pi clips the result. If an oversized first line cannot be spilled,
Pi's recovery hint stays visible. An unchanged read is deduplicated while its
slice is visible. A newer slice replaces an older one when it covers the older
slice's lines.

When the estimated prompt exceeds 40,000 tokens, the extension masks older
tool output toward 20,000 tokens, preserving the last eight tool turns and
recent errors. Working-set updates are appended as the visible slices or Git
diff stat change, and they are consolidated when pruning or a history change
already alters the prompt prefix. Request-time masks leave the
recorded previews in the session transcript. Pi's built-in compaction
continues to operate at its configured window.

Set `GRUNT_PI_DEDUP_BASH=1` before starting Pi to have the context pruner
replace repeated successful bash output of at least 1 KiB with a reference to
the first identical visible output. Pi keeps each receipt intact. References
count tool results from one in the current request. This option is off by
default. The pruner checks batches of eight tool turns, keeps at least the
last eight turns intact, and skips errors, images, spills and truncated
previews. The session transcript stays intact.

#### Pi add-on switches

Pi reads these environment variables at startup. Set one to `0` to disable its
add-on for new activity in that process. All six add-ons are enabled by default.

To persist these switches, create `~/.pi/agent/extensions/grunt-addons.json`
next to the installed `grunt-session.js`. If you use a custom Pi profile, use its
`extensions` directory. Set each add-on you want to disable to `false`.

```json
{"contextPruner": false, "receipts": false, "outlineHashline": false}
```

The extension reads the file on startup. An explicit environment value takes
precedence for its add-on. Set it to `1` to enable an add-on saved as `false`.
Beeline copies the file alongside the extension when it provisions a fresh Pi
room.

| Environment variable | JSON key | Add-on disabled with `0` or `false` |
| --- | --- | --- |
| `GRUNT_PI_CONTEXT_PRUNER` | `contextPruner` | Grunt's output previews, spill files, read deduplication, working-set notes, and request-time context pruning. |
| `GRUNT_PI_RECEIPTS` | `receipts` | Execution receipts, the Grunt state note, and receipt-backed completion checks. |
| `GRUNT_PI_OUTLINE_HASHLINE` | `outlineHashline` | Outline-first reads and hashline edits. Pi uses its built-in `read` and `edit` tools. |
| `GRUNT_PI_CARRYOVER` | `carryOver` | Importing the last completed report into a fresh session. |
| `GRUNT_PI_RESUME_STEER` | `resumeSteer` | Polling Grunt's route status after an eligible route error and sending the automatic follow-up. |
| `GRUNT_PI_VERITASERUM` | `veritaserum` | The Veritaserum turn-end audit and its revision message. |

#### Veritaserum claim checks

Grunt setup installs a Pi extension that checks completed turns with
Veritaserum. Set `TYPESAFE_API_KEY` in the environment that launches Pi to
enable its Jev classifier. For a turn with a claim to audit, Veritaserum sends
the claim and supporting session evidence to Jev. If the audit blocks a claim
such as “I pushed the commit” when the tool results show no push, the extension
asks Pi to revise it in the same session. The turn ends normally if the audit
is unavailable.

### Claude Code

Claude Code can use the Grunt profile without a paid Claude subscription.
Tested with Claude Code 2.1.331. Setup writes `~/.claude/grunt.settings.json`
(or under `$CLAUDE_CONFIG_DIR`), which Claude Code layers over your own settings
when you pass `--settings`; your `settings.json` is never edited:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8788",
    "ANTHROPIC_AUTH_TOKEN": "local",
    "ANTHROPIC_API_KEY": "",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "grunt",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "grunt",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "grunt",
    "CLAUDE_CODE_SUBAGENT_MODEL": "grunt"
  }
}
```

```sh
claude --settings ~/.claude/grunt.settings.json --model grunt
```

The four model variables make every alias a subagent might request (`sonnet`,
`haiku`, `opus`, or an agent's own setting) resolve to `grunt`, so the `Agent`
tool's subagents run on grunt. Without them a subagent asks for a Claude model
grunt does not serve. Launch without `--settings` and Claude Code is unchanged.
The same variables work exported in your shell (also `unset ANTHROPIC_API_KEY`).

If your shell exports `ANTHROPIC_API_KEY`, Claude Code does not prefer it over
`ANTHROPIC_AUTH_TOKEN`; it sends both, so your real key would arrive at grunt as
`x-api-key` beside `Authorization: Bearer local`, and an interactive session
asks whether to use the key. The empty `ANTHROPIC_API_KEY` in the profile
overrides the shell and any value in your own `settings.json`, so only the
placeholder token is sent and the prompt does not appear (checked against
Claude Code 2.1.331). Setup rewrites an older profile to add it. Grunt never
reads `Authorization` or `x-api-key` on `/v1/messages`, so a key that did
arrive would not be forwarded, stored or logged. The placeholder token satisfies
the client; the loopback daemon does not require a provider credential. Claude Code
prints a harmless `[claude-code:unrecognized_model]` warning for the custom model.
See [Claude Code gateway configuration](https://code.claude.com/docs/en/llm-gateway).

### Codex

Tested with Codex 0.170.0. Setup writes `$CODEX_HOME/grunt.config.toml` (default
`~/.codex`); your `config.toml` is not edited. Run `usegrunt codex` in the checkout or `usegrunt codex --cd <checkout>` from another directory. The launcher passes the selected directory to the local provider and forwards the arguments to Codex. For a direct `codex --profile grunt` launch, review the Grunt directory hook once in Codex’s `/hooks` menu. Codex runs it in the selected checkout, including when you use `--cd`. Grunt uses the hook’s directory only when it matches the request. Rerun Grunt setup to refresh an older profile. The provider settings include:

```toml
model = "grunt"
model_provider = "grunt"
web_search = "disabled"

[model_providers.grunt]
name = "grunt"
base_url = "http://127.0.0.1:8788/v1"
wire_api = "responses"
```

`web_search = "disabled"` is required: Codex's hosted `web_search` tool is not
supported through grunt, and the daemon rejects a request that includes it with
400. Codex's native subagents (`spawn_agent` and its companions) are on by
default and inherit the session's model, so the profile puts them on grunt too.
Codex resends the full history each turn (no `previous_response_id`). `codex exec`
needs stdin redirected, for example `</dev/null`. The same lines work in your
user `config.toml` if you want grunt as the default. See the
[official configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

### Codex source

Codex is opt-in. With the official `codex` CLI already signed in using ChatGPT,
set `GRUNT_SOURCES=codex,opencode` to enable it first. Enabling it
spends your Codex plan allowance, including the weekly limit. Without
`GRUNT_SOURCES`, grunt uses the bundled free pool and current data-sharing
approvals; it never launches Codex. With Codex enabled, select model `codex` to use only Codex.
API-key logins do not enable this source. Missing or signed-out Codex is omitted
from `/v1/models`; grunt continues through the free chain on usage limits.

grunt spawns `codex exec --json --sandbox workspace-write` in the request's working
directory. Codex can use its tools and edit files there. grunt never reads or
copies Codex login files, changes its config, or signs you in. Set
`GRUNT_CODEX_MODEL` to override your Codex default. Only the latest user text is
sent; follow-ups resume the saved thread, keyed by working directory and user
history. Session mappings last until grunt exits. Avoid pointing the delegated
Codex default back at grunt, which would create a routing loop.

### Sources and app sessions

Active bundled adapters have no static routing weights; automatic routing selects
among eligible (`score > 0`) routes purely via Thompson sampling (`drawPosterior`).
All bundled adapters accept text input.
Kilo, Zro, Token Harbor, Runcrate, LiveKit, BeatAPI, Nous, Kenari, Numes,
Darus, Aperture, Fikra, Openference, Reflection Beam,
100milionseek and Free-Pi forward function tool definitions and return
tool calls for the harness to execute.
Mistral Vibe uses the MCP tool proxy for harness tool calls. Pollinations and
Perch serve text-only requests. Providers with data-sharing policies require current
approval before they can be selected.
LiveKit's [inference data-retention policy](https://docs.livekit.io/agents/models/inference/)
states zero retention and no training by LiveKit or its underlying providers on
all plans; it does not add a policy to the existing approval group.
Each new user turn starts a task keyed by the canonical
working directory and user history. Tool results, retries and harness subagent
completion notices (`<subagent_notification>` from Codex, `<task-notification>`
from Claude Code) keep the same adapter; the model still sees the notice, but a
message holding only notices is not a new turn. No usage counters switch it ahead of quota exhaustion.

Source admission uses bounded concurrent availability probes with a five-second
default deadline. Zro instead makes a real chat request with a thirty-second
deadline, because its models endpoint still answers for paused keys. Admission
cancellation also cancels that request. Eligibility caches last thirty seconds
for positive observations, five for negative observations.
A warm eligible source can dispatch without waiting for unrelated slow probes.
These cached observations do not authorize billing or data sharing: the selected
adapter still performs its current consent, account, model and free-access checks
before sending a request. Public status and maintenance preserve their own
observation semantics; a cached eligibility check is not a generated reply.

Every bundled and optional free route has a quota policy. Local
`/v1/status` publishes it as `quotaPolicy`,
with scope for any documented numeric limits. Runcrate publishes a Monday refill, Perch a UTC calendar
month, LiveKit a calendar month and separate sliding minute limits, and Zro a
daily refill. Published cadences without an exact matching runtime exhaustion
signal are descriptive. A generic 429 can also mean congestion or a short
throttle.

A quota error switches immediately. Automatic routing pauses that adapter until
its reported retry time. Without a hint, HTTP 429 starts a one-minute pause
that doubles after consecutive rate limits up to 15 minutes. HTTP 402 without
a hint pauses for 15 minutes. One automatic request tests the route after a
pause. AnyAPI's named daily limit pauses until 00:00 UTC.
Token Harbor's account allowance API supplies the current window start and
reset. Grunt uses that reset when the weekly free allowance is exhausted, and
checks the allowance again at the reset before routing. Short request limits
still use the provider's Retry-After. Kenari uses its
documented midnight reset when the response identifies daily exhaustion and
omits Retry-After. Nous and Vikey also consume documented reset metadata.
In registry routing, other upstream failures, timeouts and provider refusals
switch immediately under the [router back-off policy](router.md#2-switching-model-score-back-off).
Caller cancellation stops the chain.
When no eligible adapter remains, the API distinguishes short transient waits
from global exhaustion: if a route will recover within 60 seconds, the API returns HTTP 429 with
`Retry-After` and `X-Grunt-Pool-State: transient_error`; otherwise it returns
HTTP 429 with `Retry-After` (the earliest known reset, or 60 seconds),
`X-Grunt-Pool-State: globally_exhausted`, and `error.code: "globally_exhausted"`
so the user sees the cause. Grunt never answers its own exhaustion with HTTP 402:
benches are short, and clients such as Claude Code and Codex stop on 402. Agent
adapters return final text, so streaming headers are sent after completion;
quota and exhaustion failures retain their HTTP status.
A source that refused the request, is retired or disabled, is not installed, or
is not signed in returns HTTP 424 with `error.code` `refused`, `not_installed`
or `logged_out`, so it does not read as an outage. Upstream failures keep
HTTP 503 and timeouts keep HTTP 504.

On handoff, the next adapter receives the original task, working-tree status,
the diff against a task-start `git stash create` checkpoint, the previous
adapter's last four KB of output, and an instruction to continue without
restarting. The checkpoint creates no branch commit or stash entry. Outside a
git repository, only task text and output are sent. If the next adapter is
Gödel Machines, it receives the approved request payload without generated
handoff context.

The package and versioned feed add tool proxy settings from `registry/mcp-tool-proxies.json`.
Copilot's sandboxed inference adapter uses `declarativeApp.mcpToolProxy: "copilot-http"`.
For a request with function tools, Grunt advertises the caller's schemas over an authenticated
loopback MCP endpoint and restricts Copilot's tool menu to those functions. Grunt returns
native tool calls to the harness, which applies its own permissions and executes them.
Send the results with their original call IDs to resume the waiting CLI. Concurrent calls
can share one assistant turn. Idle expiry, app cleanup, and daemon shutdown close the session.

The v10 feed publishes Zro, Token Harbor, and Runcrate as `declarative:openai`
entries. Runcrate selects a free matching family from its catalog. The Zro and
Token Harbor transports keep their verified fixed models. The migrated routes
use the account receipts, vault origins, quota descriptions, and data-sharing
policies associated with their existing provider IDs.

The canonical route selectors live in `registry/adapters.json`, and the
benchmark families live in `registry/models.json`. The package bundles the
registry at `dist/registry/adapters.json` after removing ended offers. Stage a
current feed with
`tsx src/registry-publish.ts registry/adapters.json --publish-v11 site/v11/registry.json`.
Site publication copies the pinned v1 through v10 feeds from the current
deployment. The v1 endpoint at `/v1/registry` mirrors `/registry.json`.

A shipped adapter id, an entry whose `install` is `declarative:openai`
(with a strictly validated `declarative` OpenAI-compatible config), an entry
whose `install` is `declarative:app` (with a strictly validated `declarativeApp`
sandboxed CLI config), or an entry whose `install` is `npm:<package>`, goes in
`adapters`; any other id goes in a top-level `candidates` list of providers
awaiting an adapter, which every client ignores. Declarative entries carry
public HTTPS origins only (never IP literals, loopback, link-local, or private
hosts, with public resolved IP enforcement at connection time), catalog family
selectors or fixed transport models, signup URLs and hints, required `expires` cutoffs, zero-price
verification settings, and versioned data-sharing disclosures, so running
daemons hot-add and route new ephemeral free API promos on the next sync
without a code release (see [router](router.md#3-slow-loop-hot-add-and-scout-mapping) and the [standard OpenAI-compatible provider recipe](providers/standard-openai-compatible.md)).
The static compatibility projections omit API adapters that require the newer
catalog or vault-host fields, including Opper.
`validateRegistry` checks the entire document. Canonical `registry/adapters.json`
and `registry/v5-apps.json` carry no `weight`, `tier`, or `modelFamilies` fields
(rejected by canonical validation). `--publish-v10` synthesizes uniform legacy
`tier` weights (`0.8` stable / `0.2` experimental) and `modelFamilies` alongside
canonical `modelScores` strictly at the export boundary so released v10 clients
remain compatible; current clients strip legacy `tier`, `weight`, and `modelFamilies`
on decode. Clients with transport-aware validation skip entries with future
`declarative:app` transport types. Unknown adapter identifiers are ignored locally and cannot install new code.
`registry/adapters.json` is the list bundled with each release, and daemons send
[usage telemetry](router.md#4-usage-telemetry) directly to US PostHog.

### Sandboxed CLI transports

Grunt supports APIs and qualifying CLI and terminal UI apps. Browser web chat
scraping and desktop IDE scraping are outside Grunt's adapter boundary.

`declarative:app` entries declare how to install, authenticate, and run an app
in its own sandbox. They carry versioned data-sharing disclosures and use an
isolated app home. The runtime supports `oneshot-exec`, `acp`, `local-http`,
and `pty-tui`. Add the last two to `registry/v5-apps.json` and advance its
`published` timestamp when changing those entries. The site merges that file
with the base registry to produce `/v11/registry.json`.

- **`local-http`** runs a CLI that exposes OpenAI-compatible chat completions.
  Configure `args` to bind the server to `127.0.0.1` or `::1`. Grunt can
  substitute a free IPv4 loopback port via `{{port}}`. Use `urlPattern` or
  `portPattern` to capture the origin or port from a complete stdout line when
  the server reports its address. A port capture implies `127.0.0.1`; an IPv6
  origin must use `http://[::1]:<port>`. Grunt checks that the sandboxed app
  owns the listener. Linux places the app in a private network namespace and
  bridges requests over Unix sockets. Linux apps that contact a remote service
  must honor the standard HTTP(S) proxy environment variables. Grunt supplies
  a proxy for public HTTP and HTTPS endpoints. macOS uses Seatbelt rules for
  loopback binding and inbound traffic. Set `apiPath` for chat completions and optionally
  `healthPath` for readiness. Inference entries can pass native function tools
  through JSON or SSE. The server starts within `startupTimeoutMs` and stays
  warm between turns up to `idleTimeoutMs`. Request timeouts, process exits,
  daemon shutdown, and `usegrunt apps clean` tear down the server.
- **`pty-tui`** runs a terminal app in a private tmux pane for each turn. It
  requires `tmux` on the host and a CLI that enables bracketed paste. The
  optional `readyPattern` and `promptPattern` can check the visible screen
  before submission. Grunt pastes the text and presses Enter, then waits
  `settleMs` for output to settle. `persisted-json` reads a changed JSON file
  at `output.path` relative to the sandbox home and extracts a string with
  `output.textPath`. Use numeric segments or `last` to select array entries.
  `screen-idle` requires `output.textPattern` to identify the reply in the
  changed screen text. Match the app's reply format so a quota or sign-in
  dialog cannot match it. Keywords inside a matched reply are reply text.
  By default, screen extraction requires `promptPattern` to identify the idle
  prompt on a line before submission. Grunt waits for that same line to be
  printed again, ignoring trailing whitespace, or for the CLI to exit
  successfully. For apps that finish by exiting, set `output.completion` to
  `exit` and omit `promptPattern` if there is no prompt to match. Both output
  modes bound output size and wait time. Either transport can declare
  `errors.quota`, `errors.loggedOut`, and `errors.refused` for CLI diagnostics.

Foreground setup for a `pty-tui` adapter can use `auth.type: "terminal"`.
`auth.command` supplies the login arguments. Each entry in `auth.steps` waits
for a `waitFor` regex in the current viewport and can paste `type: { "text": "..." }`
or `type: { "vault": "<adapter-id>" }`. Vault input requires the app's locally
approved exact CLI package version and a key saved with `usegrunt vault set <adapter-id>`. Paste presses
Enter by default. Set `submit: false` to paste only, or use `submit: true`
without `type` to press Enter. A step with `openBrowser: true` passes an HTTPS
URL from the `waitFor` match to Trusty Squire. With an explicit
`auth.browser.urlPattern`, Grunt searches the current viewport for a URL
matching that pattern. Every URL must match `auth.browser.allowedOrigins`.
Place the browser step before any vault input.

The final step waits for the CLI's success screen. Grunt then keeps the pane
open while it verifies `authFile` or `statusArgs`. `stepTimeoutMs` bounds each
step and the final verification separately, with a default of 30 seconds.
`errorPattern` can stop the steps on a provider error. Terminal output and
pasted values stay out of setup errors.

The daemon synchronizes on startup and on the
[router loop schedule](router.md#3-slow-loop-hot-add-and-scout-mapping) with
If-None-Match. Current daemons fetch the adapter list and benchmark records
together from `https://grunt.run/v11/registry.json`. Routes with catalogs select
a free model that matches their declared families and passes the
[model gate](router.md#model-gate). A catalog rename within a family requires no
registry edit. The runtime tracks route health and applies cooldowns.

An explicit `GRUNT_REGISTRY_URL` overrides this URL. It writes the
valid registry and ETag atomically in a private `registry.json` in its existing
config directory. A fetch or cache failure keeps the last good list, falling back
to the packaged list on a fresh install.
The bundled publication is the minimum revision: older cached or remote lists
cannot hide providers shipped with that package. An existing publication
timestamp is immutable; changed entries require a strictly newer `published`
timestamp, including revocations. Identical same-time data may refresh the ETag.
Each sync triggers the [route acquisition pass](router.md#1-greedy-first-pass-driver-cap).
Access checks run independently through [daily maintenance](#daily-maintenance).
The foreground wizard still installs providers
with up to six concurrent jobs and a shared Squire connection. During that setup, a private session
lease owns all providers selected for that session, including providers already
verified. Daily maintenance defers those providers. Pending
providers are also excluded from normal routing and bulk availability checks.
Heartbeat expiry and owner-process liveness prevent a crashed setup console
from leaving a permanent exclusion; normal cleanup removes only that session's
lease. This foreground gate is separate from routine background preparation;
background checks do not themselves block an already-bound healthy route.
Removing a registry entry disables it without uninstalling its files. `GRUNT_CONFIG_DIR` and
`GRUNT_PORT` select the current config directory and port. `GRUNT_REGISTRY_URL` overrides the registry sync endpoint for local development.

An explicit `GRUNT_SOURCES` list that includes Codex keeps its configured order.
Codex requires opt-in and is outside the curated registry. When an existing
automatic pool includes Codex, the routed sources retain Thompson-sampled, sticky
routing. Select model `codex` to use it directly. Model `grunt` tries it after
every routed source fails.

### Retired sources

Gödel Machines retired its free API keys on November 30, 2026.
See [Gödel's key page](https://inference.goedelmachines.com/keys).

The `apinex` source is retired. Grunt filters it out of saved source selections
and environment values, and old consent receipts cannot reactivate it. APInex
changed its recurring 25-million-unit daily entitlement to require a $5 top-up.
Grunt does not make that purchase; a one-time Telegram reward does not qualify
as ongoing free access.

The `freebuff-cli` registry entry uses the terminal app transport and
preserves the native Freebuff application and account. Text-only requests run
the stock app. Requests with tools run Freebuff 0.2.38 as a patched client:
Grunt reads the JavaScript bundle out of the binary the app installed, changes
only where Freebuff's local tools run, and starts the bundle with the same
binary acting as Bun. Freebuff still picks its own agent and sends its own
requests with its own device key and sign-in. When it reads, writes or edits a
file, runs a command, searches, or lists a folder, Grunt returns that as an
ordinary tool call to the client. The client runs it in its own folder, and
Grunt hands the result back to Freebuff. Freebuff itself runs in an empty
sandbox folder and never sees the client's files directly. Any other Freebuff
version refuses tool requests until Grunt pins it.

## Curated sources and explicit selections

The same curated registry applies to every Grunt installation. Reflection Beam
is included in ordinary onboarding. It uses Kilo's anonymous
`reflection/beam-free` route without an account key, with its own current
data-sharing receipt. Grunt checks the exact free catalog entry before inference
and requires zero-cost usage on replies. An unavailable source is skipped while
other sources continue. Adding a source never shares another user's account or
grants access to paid quota.

`millionseek` connects [100milionseek](https://100milionseek.top) through Squire
and pins `deepseek-v4.1-flash-free`. The adapter verifies the permanent combined
100-million-token daily entitlement independently of temporary bonuses, with a
00:00 UTC reset and five concurrent sessions. Its live qualification passed a
Grunt-attributed hello, native function call and exactly 198,000 input tokens;
that input limit is the approved exception to the ordinary 200,000-token floor.
Use `npx usegrunt add millionseek` to connect it separately. Signup pauses and
rate limits are honored; Grunt does not redeem reset vouchers or create accounts
to bypass limits. The relay's stated privacy protections do not establish its
unnamed upstream's retention or training practices.

The adapter requests a streamed reply with `stream_options.include_usage`. Grunt returns one
whole validated reply. MillionSeek has 120 seconds to return HTTP 200 headers because its
queue alone can take 16–18 seconds for a tiny prompt. Other streaming HTTP providers use
the 30-second default.
ACP providers have 30 seconds to send their first matching `session/update` after the prompt.
After acceptance, 90 seconds without model output triggers failover when replay is safe.
Text, reasoning and tool-call deltas count as output.
An accepted attempt can run beyond the failed-attempt recovery budget. Grunt records
recovery budget interruptions and client aborts as cancellations
without penalizing the provider. A stream without a usage block is accepted with unknown
token counts, a usage block is checked as before, and a provider that answers
with a single JSON body is parsed as before. The `/api/status` and `/v1/models`
entitlement check is reused for 60 seconds and discarded by any failed
completion. An `upstream_busy` response with a retry delay pauses automatic dispatch for
that delay without lowering the route's reliability score. An explicit MillionSeek request
receives HTTP 429 and `Retry-After`. Slow upstream failures (HTTP 502, 503, 504 or 524, a
connection reset, a cut stream, or a provider acceptance or silence timeout) bench the route for at most
15 minutes (the router caps the source's longer policy); a success resets the
count and a provider Retry-After wins. Failure streaks never retire the route.

`freepi` dynamically selects the highest-scoring eligible free model from Free-Pi's live `/client-version` catalog and verifies the observed upstream model.
Use `npx usegrunt add freepi` for its GitHub device signup; setup automatically
records the current material trace-sale policy. Every inference additionally requires
`X-Grunt-Context: public`; handoff and image requests are excluded.
Ordinary Pi sessions do not add that header. All purchased, premium and USD wallets
must be zero before and after inference (Free-Pi's own granted bonus balances
may remain), and the exact current free offer must remain valid.
Synthetic qualification passed tools, 201,074 input tokens and actual Grunt
attribution; it did not authorize submitting game or private-project content.
See the [Free-Pi guide](providers/freepi.md) for account-dependent allowances,
trace-sale terms and the limits of non-atomic wallet checks.

Standard setup records a private `automatic-pool.json` receipt anchored to the
managed service's existing source list. An ordinary update migrates a verified
managed installation only when its private setup manifest matches that list.
The daemon then considers newly curated sources even when the service file still
contains an older list. Explicitly added supported sources are retained in a
separate selection list. Those additions do not promote an experimental source into the curated registry.
Provider signup and current provider-specific consent
remain required; this receipt records source selection, not account access.
Manual daemons and explicit source overrides that differ from the anchor keep
their selected list. Malformed, shared, unowned or symlinked receipts never
expand it.

Antseed Vikey remains an explicit experimental source while usable long-input
qualification is incomplete. `npx usegrunt add antseed-vikey` installs its pinned
private buyer on Linux x64 with glibc, Node22/24 and user systemd; unsupported
platforms skip it while other sources remain usable. Existing different buyer
units and occupied ports are preserved. See [buyer provisioning](antseed-vikey-provisioning.md).
`GRUNT_OPT_IN_SOURCES=antseed-vikey` also remains supported for a daemon whose
buyer and provider-specific approval are already present.

- `antseed-vikey` uses a dedicated Antseed buyer listening on loopback port
  8381 by default. Set `GRUNT_ANTSEED_VIKEY_PORT` for a different local port.
  Run the buyer with settlement and automatic sweeps disabled, zero input
  and output price caps, and the Vikey seller pinned. Grunt checks the seller's
  live zero-price offer and verifies its attribution and pricing on replies.
  Seller rolling token limits can reject long prompts despite the advertised
  context window.
