# Changelog

## [Unreleased]

## 0.10.92 — 2026-12-31

- Reduce SQLite work on busy installations by batching diagnostic writes and indexing retention checks. Existing event limits still apply.
- Handle late provider errors when cancellation reaches the router while a request is starting. This prevents an unhandled rejection from stopping the daemon.
- Record whether a successful attempt's model label came from a response, an adapter or the requested model. Flag conflicting evidence. The [local coverage guide](docs/deepseek-coverage.md) explains how to analyze complete coding days with the repository's offline tools.
- Scope provider cooldowns more precisely and add opt-in recovery controls and provider-loss benchmarks (#614, #615, #616, #617).
- Remove the paid-only CheapLLM route from the active registry (#618).

## 0.10.91 — 2026-12-26

- Admit the opted-in IFM K2 Horizon route after its attested three-task coding qualification. Other routes keep their existing model scores.
- Share verified HTTP 429 retry deadlines across local routers using the same direct credential, endpoint and fixed model. Recheck the prepared credential before sending.
- Report recent provider attempts, rate limits and known token counts in `status --json` using the private routing history database.
- Add experimental adaptive weighting for automatic draws with multiple eligible routes. It stays off by default.

## 0.10.90 — 2026-12-26

- Stop an automatic inference-only tool request after 120 seconds on its first attempt if it has produced no usable output and has no eligible backup. Preserve earlier failover when a backup is available (#612).
- Prevent managed Pi from automatically replaying a failed request after partial output or tool execution. Test compatibility with Pi 0.85.1 and 0.99.1 (#612).
- Show time to first text and validated tool delivery separately in local diagnostics. Add an offline routing benchmark and an optional shadow scorer that never sends additional requests or changes the selected route (#612).
- Restore Kilo and Aperture AI with the zero-priced Particle model (#611).
- Check that the private file lock directory is writable before acquiring a lock (#607).
- Allow declarative CLI apps to reauthenticate during recovery and support forced reauthentication (#609). Show Trusty Squire setup blockers as approvals and identify Grunt during sign-in (#608, #610).

## 0.10.89 — 2026-12-15

- Show recoverable Grunt failovers as amber warnings in Pi instead of red errors while keeping red errors strictly for terminal failures that stop Grunt, with `resumeSteer` gating for partial-output aborts (#605).
- Reserve recovery backup budget so a single slow attempt cannot starve fallback routes, bound pre-commit tool stalls, recheck cooldowns, and align automatic legacy fallback eligibility (#604).
- Keep passed user diagnostic events from being evicted by maintenance churn, reconcile diagnostic summary counts with hourly metric rollups (preserving pre-metrics events and marking pruned pre-metrics hours incomplete), and align dashboard spend and cache reporting coverage including the route inspector denominator (#603).
- Respect `declarative.catalogModel` in registry drift checks so catalog-resolved routes are not false-evicted (#602).

## 0.10.88 — 2026-12-14

- Replay multi-turn conversation history in OpenCode over `/chat/completions` using shared marker expansion, failing fast on unsupported endpoints or replay misses so Grunt fails over cleanly without context loss (#600).
- Guard automatic multi-turn routing against CLI backends that do not support multi-turn history replay, remove post-denial native-tool retries in OpenCode so native-tool attempts fail over immediately without leaking denial text, and tighten the recovery acceptance cap (#600).

## 0.10.87 — 2026-12-14

- Add new free routes for NaraRouter with verified free account setup (#589) and BazaarLink with tool-calling support while keeping released registry feeds compatible with older clients (#588).
- Improve Freebuff and CLI transport reliability: pin Freebuff `0.2.39` inside a read-only package directory and classify PTY auth expiry as `logged_out` (#584), stage Perch and Mistral Vibe native logins (#572), bundle the OpenCode runtime plugin from TypeScript (#571), and fix IFM, Mistral Vibe, and Freebuff bridge bugs while moving Freebuff-specific logic out of the generic sandbox and PTY layers (#594).
- Consolidate core lifecycles and boundaries across routing, route availability, HTTP completion, signup attempts, vault and credential resolution, Pi runtime bundles and harnesses, declarative engines, and CLI/dashboard read models (#554–#570, #574–#575, #577–#583, #587, #590–#593, #595–#597), including keeping provider keys in the selected vault, respecting setup cancellation and service overrides, fixing `setupAccountPath` reuse options, and defaulting Trusty Squire interactions and hints to profile `grunt` (#563).
- Harden tool qualification, Fleet Signals, and tests: stop `qualify-tool-route` from failing routes on valid tool calls or null stream IDs and add flat `apply_edit` and tool-error recovery support (#576, #585), fix Fleet Signals app routes and migrations while switching to its dedicated deployment secret (#573, #586), and remove passive dashboard and production test-stub paths while hardening the test suite with explicit skips, isolated builds, and deterministic timing (#596, #598).

## 0.10.86 — 2026-12-13

- Simplify `StickyRouter` to sequential fallback while unpinning stalled sticky routes (#552), bound post-failure route checks and automatic retries to a single wall-clock recovery deadline (#543), consolidate eligible provider filtering and candidate ordering (#548), remove legacy adapter weights in favor of pure Thompson sampling with conservative speed defaults for zero-win fleet priors (#538), and fix silent-stream acceptance hangs, post-acceptance retry budget accounting, and per-endpoint preflight timeout classification (#528).
- Enforce live tool-call validation on every coding turn (#544), require a working routed tool call before Grunt setup announces Ready (#542), replay multi-turn CLI history ending in user messages (#551), and run Freebuff as a patched local client for tool-calling requests inside a neutral sandbox (#425).
- Capture upstream token usage for Hermes, Mistral Vibe, and OpenCode, exposing asynchronous usage backfills to the diagnostics cursor so previously unmetered CLI routes report input and output tokens (#539).
- Unify model scoring and remove separate route tiers and experimental routing (#537). Add a one-time coding competency filter, dynamic scored catalogs, and public metadata sync (#533, #534), match organization-prefixed `tbench.ai` model names while restoring the Ergo 1.0 benchmark (#535), switch Darus to scored model families while classifying empty catalog refusals as ended offers (#530), and verify the registry-only standard OpenAI-compatible provider path with streaming and abort fixes (#550).
- Raise Pi's default max output tokens to 65,536 while clamping per-route `max_tokens` to each provider's actual ceiling (#549), extract the Pi session extension into standalone `grunt-session.js` (#546), and consolidate CI workflows with a packed CLI extension smoke check (#547).
- Improve automated browser signup and key management: run background recovery signups concurrently with a shared BrowserSquire (#545), recover existing accounts through Trusty Squire (#529), require declarative key capture and handle native key-name prompts (#531), retain newly captured signup keys through temporary test failures (#532), and reuse standing Trusty Squire egress grants with `@trusty-squire/mcp` `1.4.1-rc.4` (#536).
- Remove legacy Milo migration paths, environment variables, service units, and configuration directory fallback (#540). Grunt now resolves state solely from `GRUNT_CONFIG_DIR` or its platform default (`$XDG_CONFIG_HOME/grunt` or `~/.config/grunt` on Linux and macOS; `%LOCALAPPDATA%\grunt` or `~\AppData\Local\grunt` on Windows) and manages only the Grunt service identity (`grunt.service` on Linux, `ai.grunt.service` on macOS, and the Grunt Scheduled Task on Windows). Operators upgrading from an older pre-rename installation must migrate their service unit, `GRUNT_*` environment variables, and state directory first; see [Compatibility with existing installations](docs/reference.md#compatibility-with-existing-installations).

## 0.10.85 — 2026-12-12

- Resolve free routes from providers' live model catalogs by matching benchmarked model families across vendor prefixes, build dates, and offer suffixes—updating Darus from its retired pin to its catalog-listed free DeepSeek V4.1 Flash offer—and publish catalog schema v10 while keeping v1–v9 feeds staged for older daemons (#511, #516).
- Persist the remaining managed Pi add-on switches (`carryOver`, `resumeSteer`, and `veritaserum`) in `grunt-addons.json` beside the managed extension, keeping explicit environment overrides ahead of saved settings and all add-ons enabled by default (#510).
- Drive provider signup through Trusty Squire 1.4's native browser client, vaulting captured keys directly, waiting for Antseed's buyer catalog, handling Token Harbor's empty key form, and placing Perch's private workspace outside enclosing Git repositories (#515).
- Initialize Trusty Squire before provider browser signups, migrate stale Milo entries out of Pi's active config with private backups, and show runnable `npx usegrunt status` and `npx usegrunt dashboard` footer commands (#512). Resume background signups without an operator model (#513), and recover from the current browser page while skipping quota-exhausted signup operators (#514).
- Select and reuse one signup email across forms, Google OAuth, and Squire's Gmail verification actions without exposing the address or verification codes to inference (#517, #525).
- Let Trusty Squire handle human-verification checks instead of aborting early (#518), wait for verification widgets to clear (#522), skip redundant typing into already-filled fields while refreshing stale references (#523), and guide the signup model when a typing choice is rejected (#524).
- Write redacted private diagnostics for stalled or slow browser signups and print the report path on failure (#519), prevent repeated unchanged clicks while tracking tab changes and unclassified blockers (#520), and show setup phases and blocker categories in CLI output (#521).

## 0.10.84 — 2026-12-10

- Managed Pi add-on switches can be set persistently in `grunt-addons.json` beside the managed extension; explicit environment values still win and defaults are unchanged. The coding eval forwards per-arm switch values (#508).

## 0.10.83 — 2026-12-10

- Mistral Vibe and Hermes resume a valid tool continuation from the caller's conversation instead of refusing it as text-only, and Hermes passes prompts containing CR/control characters safely (#505).

## 0.10.82 — 2026-12-10

- Add one switch per managed Pi add-on (context pruner, receipts/state note, outline and hashline tools, carry-over, resume steer, Veritaserum hook) so each can be evaluated on its own; defaults are unchanged (#502).

## 0.10.81 — 2026-12-10

- Never let a Grunt-injected note (working set, spill index, receipt state, carry-over) be the final outbound message; the model always ends on the real conversation (#499).

## 0.10.80 — 2026-12-10

- Give MillionSeek a longer acceptance window that fits its queue, accept its completed replies, and treat its 503 upstream_busy with retry_after as a short cooldown (#497).

## 0.10.79 — 2026-12-10

- Pi's context pruner budgets masking on tool-result text only (mask above 256 KiB, stop at 192 KiB), so a long assistant history no longer masks every older tool result and forces re-reads (#494).

## 0.10.78 — 2026-12-10

- Stop resending completed turns' thinking in managed Pi requests and compaction summaries; thinking in an active tool-call chain is kept for providers that need it (#492).

## 0.10.77 — 2026-12-10

- After Pi compacts, deliver the Grunt receipt state ahead of the task instead of appending it after the compacted history (#490).

## 0.10.76 — 2026-12-09

- Mount sandboxed CLI workspaces at the request's working directory so Hermes and other sandboxed CLIs present the real project path instead of /sandbox/work (#488).

## 0.10.75 — 2026-12-09

- Tell the model the request's real working directory when an isolated CLI route (Mistral Vibe, Hermes, Freebuff CLI, OpenCode, Perch) serves a turn, instead of the CLI's temporary workspace (#486).

## 0.10.74 — 2026-12-09

- Only real model output renews a streaming route's liveness limit; a provider sending only keepalive pings now times out and cools down, so retries move to another route (#484).

## 0.10.73 — 2026-12-09

- Put the Grunt receipt state into Pi's system prompt instead of appending it after the user's prompt, so the instruction stays the last message the model sees (#482).

## 0.10.72 — 2026-12-09

- Check Pi's completion claims against local execution records before Veritaserum reviews them. Track edits, the current Git commit, and how many tests actually ran, so an exit code of zero with no tests run or only skipped tests gets flagged (#478).
- In managed Grunt Pi sessions, `read` shows an outline first for large files. Bundled tree-sitter WASM grammars can also outline embedded `<script>` and `<style>` blocks. The `edit` tool uses line hashes to detect when the lines it targets have changed (#479).
- Grunt Pi trims oversized reads and terminal logs as they arrive and includes references to saved output. It keeps one copy of unchanged reads, folds file excerpts that newer reads replace, and masks older tool output in batches (#480).

## 0.10.71 — 2026-12-09

- Automatically upgrade installed declarative CLI apps such as Hermes when they are next used after their package spec changes. Let app cleanup finish before starting a pending upgrade (#475).
- Stream BeatAPI replies, preserve the specific reason for timeouts, and check the BeatAPI balance after stream errors (#476).

## 0.10.70 — 2026-12-09

- Remove the managed Pi extension's tool-result rewriting; Pi keeps tool results whole and relies on its own compaction within the 262,144-token window (#473).

## 0.10.69 — 2026-12-09

- Record each request's composition (system, user, assistant, tool-result and tool-definition bytes, and tool count) on the request.start diagnostic event (#470).

## 0.10.68 — 2026-12-09

- Keep Pi tool results intact while the estimated context stays within 75% of the window; when over budget, stub bulky lookup and test output first, then superseded file reads, and keep current file contents longest. Raise the single-result clip from 4 KiB to 64 KiB. This stops Pi from rereading files it already read (#468).

## 0.10.67 — 2026-12-09

- Record the real response size of streamed replies that carry only tool calls, and keep attempt records when the diagnostics journal reaches its cap, so successful model calls are no longer logged as zero-byte requests without attempts (#466).

## 0.10.66 — 2026-12-09

- Keep Pi's wait-and-resume loop checking route readiness at least every 30 seconds while every scored route is busy, so one long cooldown deadline no longer leaves a turn stalled after another route recovers (#462).

## 0.10.65 — 2026-12-09

- Grade models relative to DeepSeek V4.1 Flash on the same benchmark version (at least 74% of its score, identical to the previous Terminal-Bench 4.1 bar), and repin Kilo to Particle 1 (#460).
- Park a provider locally when its account has no credit or no active plan (Openference's "Add credits to continue"), cleared by re-adding it (#459).
- Carry the previous session's final report into a fresh managed Pi session in the same working directory (#458).
- Honor local pacing during source maintenance checks, so a paced route is no longer marked "setup incomplete" (#457).

## 0.10.64 — 2026-12-09

- Keep client tool-call arguments intact through Pi context compaction for CLI-app providers (Mistral Vibe, OpenCode), which previously fell into a loop of empty-argument tool calls (#455).

## 0.10.63 — 2026-12-08

- Forward local pacing and busy limits through source wrappers so production-wrapped routes such as BeatAPI skip before dispatch during cooldown and report accurate `/v1/status` limits (#453).

## 0.10.62 — 2026-12-08

- Skip locally paced routes such as BeatAPI before dispatch while they are cooling down instead of burning an attempt (#447).
- Classify MillionSeek in-band `upstream_stream_error` SSE frames as `error_event` without leaking provider text or reasoning, so automatic routing falls back cleanly (#447).

## 0.10.61 — 2026-12-08

- Raise the managed Pi window to 262,144 tokens, keep file reads within the 4 KiB preview cap, and replace tool results older than four assistant turns with one-line stubs in the model's context (#449).
- Pi waits and resumes when Grunt answers that no scored tool-capable adapter is available, and Grunt now sends a Retry-After on that response (#450).
- Update Veritaserum to 0.7.2: a turn that promises an action and ends without doing it is blocked with "do it now".

## 0.10.60 — 2026-12-08

- Treat billing and exhausted-quota notices delivered inside successful completions as quota failures, so they fail over instead of reaching the client as an answer (Openference's "Add credits to continue") (#446).

## 0.10.59 — 2026-12-08

- Accept every Terms of Service and optional consent by default during signup and onboarding (data sharing, training, retention, memory, observability, marketing, cookies); only a paid plan, payment, upgrade or billing choice stops a signup. A provider's consent-required 403 is no longer recorded as an account ban, and UnoRouter is onboarded through its consent page (#443).

## 0.10.58 — 2026-12-08

- One global acceptance and liveness rule replaces per-provider first-output deadlines: a provider must accept (streaming headers or first ACP update) within 30 s, then any bytes keep it alive until 90 s of silence; Grunt's own cancellations never count against a provider (#441).
- Keep confirmed provider account bans local to this machine and stop retrying them, without retiring the route for other users (#437).
- Audit Pi turns through Trusty Squire's Jev route when no Typesafe key is set, via Veritaserum 0.7.1 (#438).
- Onboard CheapLLM, send only the selected tool for named calls on declarative API routes, and load the cached registry before configuring newly synced sources (#440).

## 0.10.57 — 2026-12-08

- Grade models on the Terminal-Bench version their publisher reported, against DeepSeek V4.1 Flash's score on that same version; Solar Mini 4.5 is admitted, and the AnyAPI, InferAll, Opper and Aperture routes are retired because their only models fall below the margin (#431).

## 0.10.56 — 2026-12-08

- Keep Pi working through provider trouble: resume on Pi's flattened Grunt 429 with 5/15/45-second backoff while checking route readiness, and treat an empty length stop on a one-token request as a compaction signal instead of a provider failure, so it no longer cools routes (#434).

## 0.10.55 — 2026-12-08

- Fix mid-session stalls: attempts Grunt cancels no longer cool a route, large coding turns get enough time for a slow first reply, active streams clear the first-output deadline, and Pi waits out an all-routes cooldown and resumes instead of ending the turn (#432).
- Keep MillionSeek's untranslatable native tool calls out of assistant text and forward schema-valid calls to declared client tools, including Pi MCP bridges (#432).

## 0.10.54 — 2026-12-08

- Raise the managed Pi working context from 65,536 to 131,072 tokens, with the compaction reserve scaled to match; existing managed Pi configs upgrade automatically (#428, `788ce09`).
- Record public Terminal-Bench scores for the idle providers' models and repin OrcaRouter to free DeepSeek V4.1 Flash after Hy4 Preview scored 19.1 (#429).

## 0.10.53 — 2026-12-07

- Make MillionSeek a coding route: its upstream agent's tool calls are translated by capability onto the client's own declared tools (Pi, Claude Code and others), verified with live Pi and Claude Code coding turns (#426, `28dfea6`).
- Forward native tool calls through BeatAPI and Hermes (#423, `2ef2cdd`).
- Publish Zro, Token Harbor and Runcrate as migrated OpenAI routes (#421, `ce53cb8`).
- Remove the policy-refusal line from AGENTS.md (#424, `c1294c4`).

## 0.10.52 — 2026-12-07

- Forward native tool calls for Cloudflare (Gemma 4), EXAONE and Mistral Vibe, verified with live qualification and real Pi coding turns (#419, `5bbdca1`).
- Restore live free model pins for Numes, Darus, EXAONE and FreePi, re-capture Kilo's credential, and record onboarding blockers for the registry candidates (#420, `6e0aa0e`).
- Honor provider quota deadlines and rate-limit hints, and stop sending requests to a provider while it refuses (#418, `a68eb52`).
- Run OpenCode as a native ACP app (#393, `5e9dd62`).
- Add a Lessons section to AGENTS.md (#417, `1660708`).
- Update Veritaserum to 0.7.0: a blocked "done" claim now asks the agent to do the work and show evidence, with an honest done/left list after two blocks in a turn.

## 0.10.51 — 2026-12-07

- Cap each new Pi read, bash and MCP text result at 4,096 bytes with an exact continuation pointer (the full result stays available to Veritaserum), let experimental models only open a coding session and keep a healthy single-model trial while every mid-session replacement and compaction summary uses scored models, report per-route context windows and their source in `/v1/status`, and retire `gemini-3.5-flash-lite`, `glm-4.5-flash` and `ernie-5.5-flash-preview` after the December 7 coding incident (#415, `c2a88f3`).
- Simplify the README to a short overview with the details in `docs/reference.md` (#414, `8fb4848`).
- Update Veritaserum to 0.6.0: exact audit accounting (Pi blocks are now recorded as blocked), no lost queued audits, and verified installs.

## 0.10.50 — 2026-12-07

- Audit every completed Pi turn with Veritaserum 0.5 inside the agent's own process and steer a confident unsupported claim (for example "committed and pushed" with no push in the turn's tool calls) back to the agent for revision; blocking is always on and the turn ends normally when the audit cannot run (#411, `05b2f96`).

## 0.10.49 — 2026-12-06

- Stop rewarding `finishReason === 'length'` replies in Thompson Sampling and trial promotion, unpin session stickiness and avoid immediately redrawing a truncated route when another eligible route exists, and raise Grunt's managed Pi output/compaction headroom to 12,288 max output tokens (`reserveTokens: 16384`, `keepRecentTokens: 14336`) with automatic migration from 8,192 profiles (#409, `78cdeb1`).

## 0.10.48 — 2026-12-06

- Reset the shared routing-history SQLite connection on every lock retry to eliminate intermittent `SQLITE_BUSY` commit races across concurrent processes (#406, `cfcd61e`).
- Make Cloudflare (`@cf/google/gemma-4-26b-a4b-it`) plain-chat-only for tool turns (preserving plain text and `look` vision) and raise Grunt's managed Pi working context to 65,536 tokens with automatic migration from legacy 36,864 profiles (#407, `22036c2`).

## 0.10.47 — 2026-12-06

- Remove the legacy `freebuff` adapter and its disabled marker; `freebuff-cli` is the single Freebuff route (#402, `6b056d2`).
- Make Mistral Vibe plain-chat-only, because Vibe 3.1.2 always exposes its built-in tools to the model (#403, `dbe1168`).
- Make exaone, millionseek and beatapi plain-chat-only, because their upstreams break tool calls, and raise BeatAPI's first-output cutoff to 45 seconds (#404, `d5c87f4`).

## 0.10.46 — 2026-12-06

- Forward `tool_choice` constraints across OpenAI-compatible adapters (#398, `c46abe9`).
- Honor a declarative app's `timeoutMs` for the first-output deadline, and update the Hermes free model (#399, `0c92e52`).
- Accept Mistral Vibe 3.1.2 MCP tool effects and discovery entries (#400, `ae021c7`).

## 0.10.45 — 2026-12-06

- Route with pure Thompson sampling and add an experimental model gate: `GRUNT_EXPERIMENTAL_MODELS=1` also routes to trial-graded models (#395, `386ebb2`).
- Admit models by measured benchmark quality instead of a fixed family list, and restore offers that the old list had retired (#380, #385).
- Bench a provider only after a real request fails, only until the provider's own retry time, and clear the bench on success. A request that names a source always reaches it, and skipped routes report their real reason, such as quota, instead of "not installed" (#381, #382, #386).
- Pause bare 429s briefly, stop false context-limit refusals, learn input limits from size refusals and reject empty truncations (#369, #370, #379).
- Send user text to CLI providers, deliver tools over MCP, add registry-driven terminal sign-in for sandboxed CLIs, and admit Freebuff for plain chat (#384, #388, #389).
- Enable Free-Pi for public GitHub work. Handle Perch plan prompts, recover MillionSeek keys, match the Openference offer, and replace rejected saved API keys in the background (#383, #385, #390).
- Route tool requests through listed providers and stop the tool qualifier from failing routes for the model's tool choice (#374, #378).
- Accept every provider's data-sharing policy by default, reserve Pi reply headroom before compaction, and remove the unused JSON tool bridge (#371, #377, #394).
- Registry: onboard Hermes Agent CLI, close autonomous candidate intake, audit built-in adapters, record Dec 4 and Dec 6 qualification findings, and deploy fleet signals on its custom domain (#364, #366, #367, #373, #376, #392, #396).

## 0.10.44 — 2026-12-03

- Detect stalled or failed requests faster, move unhealthy routes down the live routing order, improve recovery when routes degrade, and make route counts in `usegrunt status` more accurate (#357, `00b951e`).
- Use fleet health from the last 15 minutes as an extra routing signal and check provider catalogs daily for model changes (#358, `8f5158a`).
- Add `scripts/qualify-tool-route.mjs` to verify that bridged routes can handle coding tool calls before enabling them for tool traffic (#360, `6769b82`).
- Resume sandboxed Copilot sessions through Grunt after the client returns tool results (#361, `37c212d`).
- Add sandboxed local HTTP (`local-http`) and terminal (`pty-tui`) transports for declarative CLI apps in `registry/v5-apps.json` (#359, `d1bcd2b`).
- Restore the daily PostHog fleet audit with `scripts/fleet-report.mjs` (#362, `7cd72be`).
- Use Discounted Thompson Sampling to favor routes with recent reliable, fast results. Quarantine tool routes that return broken tool responses even with `HTTP 200` and require a successful probe before restoring tool traffic. Add a Cloudflare Worker collector in `workers/fleet-signals/` (#363, `2f754e0`).

## 0.10.43 — 2026-12-03

- Upgrade `@trusty-squire/mcp` to `^1.2.6` and wire manual signup capture (`operate_click` clipboard/DOM capture, `operate_extract`, `operate_type`, and `operate_navigate`) in embedded Trusty Squire signup sessions (#354, `0e9ffa7`).

## 0.10.42 — 2026-12-02

- Enforce a native function-tool coding floor for automatic tool requests, tighten managed Pi to a 36K context with no client retries and earlier compaction, bound auto-resume nudges, and fix the millionseek catalog check (#352, `8481bbe`).

## 0.10.41 — 2026-12-02

- The managed Pi extension also resumes a stopped turn after Grunt's 429 quota response (every adapter skipped or refused), not only 402 pool exhaustion, and ignores routes that refused the stopped turn's prompt size or tools when waiting for recovery (#350, `d87de22`).
- Promote verified Opper and Z.ai registry candidates to adapters (#345); deploy grunt.run through Cloudflare Pages (#349).

## 0.10.40 — 2026-12-02

- Setup wizard: the first prompt explains which coding agent will use Grunt and what the browser helper does with no agent selected; slow steps show what Grunt is waiting on with an elapsed time updated in place; the provider table stays within the terminal height and collapses deferred providers into one count; when Squire's broker is not running, setup installs it with the same service installer `connect` uses and continues to Google sign-in (#343, `812def7`).

## 0.10.39 — 2026-12-02

- Recovery treats reconnecting a provider whose credentials already exist (for example BeatAPI's reused verified access or a verified native OpenCode login) as reuse rather than a new opening and advances to the next provider; the managed Pi extension resumes the same session once Grunt's status reports a routable route after pool exhaustion (#344, `3872b1e`).
- Add `opper`, `axforge`, and `zai` as registry candidates with signup hints (#342, `ab794dc`).
- Setup wizard: isolate Trusty Squire native addon crashes and Node ABI changes, print short step summaries, show providers only as they start signing up, finish with a `Ready!` summary and harness launch lines, and add the `grunt.run/harnesses` guide (#338, `1d97d56`).
- Base background signups on a great-fit reserve with an exhaustion bypass and demand triggers (#341, `ee662fa`).

## 0.10.38 — 2026-12-01

- Record provider qualification results across `registry/adapters.json` and all four published feeds: retire `alysis-code`, update `inferbase` and `tokenrouter` notes for deferred human verification during signup, and update `kyrune` notes for its pinned tool-probe outcome (#339, `bcf6015`).
- Show exact, platform-aware copy-pasteable install and recovery commands (`src/local/dependency-hints.ts`) across missing dependencies (Node.js 22/24 LTS, npm, Python 3.12+, `uv`, `git`, `tmux`, harnesses, and verified Trusty Squire `connect` commands) and CLI, setup, service-manager, permission, vault, observe, update, and UI error states on Linux, macOS, and Windows (#337, `753b2e3`).
- Clarify the local web dashboard (`usegrunt ui` live SSE UI and static HTML snapshot export): separate ready routes from quota-limited and error-cooldown routes across summary cards (`coolingDownCount`, `quotaLimitedCount`, `erroredCooldownCount`) and `Ready`/`Cooling down` filter tabs, surface measured cache hit rate first with a low-sample guard (`CACHE_LOW_SAMPLE_TOKENS = 1000`) and unreported-volume breakdown, and default the hourly chart to the most recent substantive hour instead of a sparse in-progress UTC hour (#335, `d83a558`).
- Exclude last-resort (`fit: "poor"`) routes from the background recovery signup open-route cap (`countsTowardRecovery`) so weak fallback routes do not block Grunt from opening ordinary coding routes (#336, `0652319`).
- Retire `goedel` in the canonical `registry/adapters.json` (adding it to `retired`, preserving active experimental tier weights for `fikra`, and syncing all four published feeds) (#334, `ac625f1`).
- Default Pi `bash` tool calls to a two-minute (`120s`) timeout in Grunt's managed Pi extension (`grunt-session.js`) when no explicit `timeout` is provided (#333, `a036109`).

## 0.10.37 — 2026-12-01

- Preserve upstream `reasoning_content` across streaming and buffered adapters, `/v1/chat/completions`, and `/v1/responses` usage (`reasoning_tokens`), keeping reasoning deltas uncommitted before answer text/tool calls so failed or hedged attempts never leak into fallback replies, and gate outgoing reasoning request parameters and historical `reasoning_content` strictly behind explicit per-adapter opt-in (`declarative.reasoning`) (#331, `823968e`).
- Lower managed Pi's default `maxTokens` from `65536` to `16384` (migrating legacy managed `65536`/`4096` profiles while keeping `contextWindow` at `128000` and leaving user-customized values untouched) and clamp outgoing `max_tokens` per route in `DeclarativeApi` and `FreeApi` against each model's output limit and remaining context headroom to prevent `context_length_exceeded` HTTP 400 errors (#330, `8a1d8fd`).
- Tag the nine active native function-tool DeepSeek V4.1 Flash adapters (`zro`, `tokenharbor`, `runcrate`, `livekit`, `beatapi`, `openference`, `darus`, `millionseek`, `freepi`) as `fit: "great"` across `registry/adapters.json` and all four published compatibility feeds so `StickyRouter` prefers them before falling back to unset or JSON-bridged routes (#329, `c2b55fa`).
- Reject bogus tool-forbidding `type: "final"` refusals in `JsonToolBridge` as tool-scoped failures (`response_tools`) so `StickyRouter` fails over instead of ending coding turns prematurely, clarify the bridge prompt so client tool calls are explicitly expected, and allow an optional brief `"thought"` or `"plan"` field on bridged envelopes (#328, `e7126bb`).
- Track measured cached input tokens (`cachedInputTokens`) across adapters, local `/v1/responses` and `/v1/chat/completions` usage encoders, `attempt.finish` diagnostics, SQLite hourly metrics, `/v1/observe`, and the local dashboard (#327, `d3d1bf9`).
- Prevent tail-route failover thrashing: skip small-context routes (`orcarouter`) automatically when prompts exceed their conservative token cap and treat `err_free_prompt_cap` / context-length overflows as non-cooldown `request_size` failovers; attach Gemini's `skip_thought_signature_validator` sentinel to unsigned cross-provider tool history so sticky follow-up turns do not HTTP 400; and escalate backoff across sequential HTTP 529 bursts while ignoring late concurrent stragglers (#325, `fcb103e`).
- Keep daily maintenance health checks from consuming the setup wizard's background account-acquisition handoff when maintenance reads a released setup session first (#326, `1fd9ac2`).
- Retire Goedel from setup, routing, and published registry feeds now that its free API has ended, move Darus setup, catalog, account checks, and inference to GatewayAI (keeping the Darus descriptor alias, skipping legacy-origin keys, and requiring an explicit GatewayAI origin for Darus environment keys), and update the landing page provider count (#324, `f7fd2ab`).
- Exclude skipped deferred maintenance checks (`outcome: "skipped"`) from dashboard request totals, pass/fail rates, latency histograms, failover counts, and `/v1/diagnostics/summary` (#323, `19b3789`).

## 0.10.36 — 2026-12-01

- Bridge client function tools through OpenCode (`JsonToolBridge`) and enforce a single upstream inference call per request via a local one-shot proxy (`oneOpenCodeCall`), while remembering rejected OpenCode models across requests (#276, `821bf71`).
- Select free models from live provider catalogs across OpenCode (`models.opencode.ai/api.json`), BeatAPI, `DeclarativeApi`, Kilo, Numes, and Nvidia, refreshing and falling back to available free models when preferred models are unavailable or return HTTP 404 (#276, `821bf71`).
- Lower the initial slow-upstream provider cooldown from `300s` to `60s` (`DEFAULT_SLOW_UPSTREAM.baseSeconds`) so transiently slow routes recover sooner (#276, `821bf71`).

## 0.10.35 — 2026-11-30

- Add keyless `web_search` and `web_fetch` tools to Grunt's managed Pi extension (`grunt-session.js`) backed by Exa MCP with automatic Firecrawl MCP fallback, restricted to active Grunt sessions (`provider === "grunt"`), rejecting private, local, or credentialed URLs, bounding response sizes and timeouts, and returning clean empty-result or unavailable messages when backends fail (#320, `b17dc84`).
- Pin `opencode` strictly to `deepseek-v4.1-flash-free` across `registry/adapters.json` and all four published compatibility feeds (`site/registry.json`, `site/v2/registry.json`, `site/v3/registry.json`, and `site/v4/registry.json`), removing `big-pickle` from its live model list (#319, `2ee3398`).
- Quarantine `reflection-beam` (`reflection/beam-free`) and unmeasured non-DeepSeek routes (`exaone`, `inferall`, `orcarouter`, `omi`, and `copilot`) as last-resort routes (`fit: "poor"`) across `registry/adapters.json` and all four published feeds so they only answer when all primary routes are unavailable (#318, `bd80dbb`).
- Update the fresh-image substitution placeholder on text-only routes to instruct models not to guess unseen image contents and to use the `look` tool if available or say they cannot see it (#317, `8485ec0`).

## 0.10.34 — 2026-11-30

- Add the on-demand `look(image_path, question)` tool to Grunt's managed Pi extension for screenshot inspection over image-capable routes only: requests send `X-Grunt-Require-Image: 1` without a session ID so the main coding session stays pinned on its primary route, bypass local housekeeping and text-only image substitution, read local image files with nonblocking bounded chunk reads, and return `"no vision model available right now"` when no image-capable route can serve the request (#315, `1b55397`).
- Configure Pi's managed `grunt` model with `input: ["text"]` (migrating existing managed `["text", "image"]` entries in `models.json` on setup and update) so Pi's `read` tool stops attaching raw pixels to text-only sessions, and substitute fresh user and tool-result images with plain-words notes (`[image, not viewable by this model]`) on text-only routes while still sending original pixels to image-capable routes (#314, `25b5a8e`).
- Quarantine weak models (`gemini`, `cloudflare`, `kenari`, `aperture-ai`, `anyapi`) as last-resort routes (`fit: "poor"`), add cross-harness session pinning across Pi (via the managed `X-Grunt-Session-Id` extension), Claude Code, Codex, OpenCode, and a generic conversation-anchor fallback, and simplify route switching to failure-only while yielding last-resort pins when primary routes recover (#313, `5e0133c`).

## 0.10.33 — 2026-11-29

- Untangle the Grunt codebase and harden streaming, failover, and routing: refresh activity-aware deadlines (`createActivityTimeout`) while SSE streams make progress and report post-headers stream timeouts as `<provider> stream timed out` instead of `endpoint is unavailable`; add a short (`350ms`) peer-settlement window to cold and fallback availability probes so fast lower-ranked routes do not preempt healthier peers after cache expiry; unify stream-commit replay safety in `attempt-context.ts`, let active `DeclarativeApi` streams drain cleanly on their original client across registry refreshes, and eliminate all production circular imports via extracted leaf contracts, unified HTTP transport, daemon client, lease locks, and descriptor-driven setup/source factories (#311, `58a35ea`).

## 0.10.32 — 2026-11-29

- Reset per-draw probe and wait budgets (`coldProbeEnds`, `idleWaitEnds`, and `yieldedMetadata`) across `StickyRouter` failovers, and report a short transient wait (HTTP `429` with `Retry-After`) instead of terminal `402 globally_exhausted` when pending cold availability probes exceed a draw's probe budget (#309, `a285a20e`).

## 0.10.31 — 2026-11-29

- Improve coding reliability across deadlines, Pi context, and routing: raise the first-output, idle, and backup-hedge deadlines (`45s`, `25s`, and `20s`), fail over after `60s` of reasoning-only streaming without visible text or tool calls, raise Pi's default working context window to `128,000` tokens (migrating existing managed `65,536`-token configs), promote Token Harbor and Runcrate (`DeepSeek V4.1 Flash`) to `stable` tier weights, and exclude Kilo's `reflection/beam-free` from tool-calling rotations (#307).
- Fail over on empty final completions (`response_empty`) when a source finishes with no tool calls and only empty or whitespace text (unless truncated by `length`), and hold leading whitespace until non-whitespace text arrives before committing streamed output (#306).

## 0.10.30 — 2026-11-29

- Migrate the remaining compatible providers (`zro`, `tokenharbor`, `runcrate`, `cloudflare`, `fikra`, `reflection-beam`) onto registry-driven generalized adapters, and drive native browser auth for `mistral-vibe`, `livekit`, `perch`, `nous`, and `freepi` from the bundled registry (#304).
- Shorten the error shown when no route can serve a function-tools request to its first sentence (#303).
- Migrate six vetted providers (`kenari`, `goedel`, `aperture-ai`, `openference`, `darus`, `millionseek`) onto declarative adapters (#302).
- Record the upstream model (`X-Grunt-Model` header, `model` on `request.finish` diagnostics events, and `upstreamModel` in `/v1/observe`) alongside the provider (`X-Grunt-Source`) on Grunt inference responses (#301).

## 0.10.29 — 2026-11-29

- Bump `@trusty-squire/mcp` to `^1.2.5`.
- Add image and function-tool routing for Gemini 3.5 Flash-Lite through Free accounts connected by Trusty Squire. Read shipped adapters' input modalities from the canonical registry and keep the Pages feeds compatible with 0.10.28 and earlier (#299).
- Record a provider account suspension that a signup returns as a page error code (Openference: `/login?error=account_suspended`), and check every page the fallback operator observes, not only its last drive result: the drive ends at the refusal and `refused-providers/<provider>.json` stops later signups until `usegrunt add <provider> --force` (#298).

## 0.10.28 — 2026-11-29

- Drive every browser signup through the machine's one Trusty Squire broker (requiring `@trusty-squire/mcp` `^1.2.2`) and remove Grunt's own browser profile (`GRUNT_BROWSER_PROFILE_DIR`, isolated profile/session path checks, profile-email lookup, `captureSource`, `SIGNUP_CAPTURE_SOURCES`, and `UNSURE_DRIVE_CONTROLS`): Grunt now reuses or starts the machine's Squire broker profile (`TRUSTY_SQUIRE_PROFILE_DIR`, default `~/.trusty-squire/chrome-profile`), serializes one signup turn per process, refuses older kits that launch their own profile, and still returns captured keys to Grunt's local vault. Registry hints are now framed as new-signup steps that existing accounts skip; Darus setup starts at `/masuk`, recovers existing accounts via email password reset (`Lupa password?`) before registering, reuses or creates one key without the conflicting key-naming hint across published registry feeds; 100milionseek recovers an existing account's key by email before stopping on paused sign-ups; and Free-Pi accepts an issued device-auth token even when the browser drive ends unsure (#291).
- Preserve the running Grunt background service during provider setup and no-op updates: adding or configuring a provider now leaves an active daemon running unless its reported version from `/v1/observe` differs from the installed package (only replacing the runtime and restarting on a verified version change or when starting a stopped or legacy service, with rollback on failure), while the running daemon reloads the registry on `X-Grunt-Setup-Complete: 1` and refreshes its managed pool to enroll newly added providers and opt-in sources live. `usegrunt update` likewise leaves an active daemon untouched when it is already running the latest npm release (#296).
- Fix Omi CLI setup snags and publish GitHub Copilot CLI (`copilot`, `@github/copilot`, GitHub Copilot Free) as a sandboxed `declarative:app` adapter with `utc-monthly` quota policy and sandbox `seedFiles` support (`.copilot/settings.json`). `declarative:app` setup now appends `auth.codeQueryParam` (such as Omi's `code`) to device-code URLs and forwards `user_code`, `code`, and `verification_code` facts to Trusty Squire, sets `BROWSER` to the sandbox opener, avoids duplicating inline provider hints, cancels the browser drive once the CLI finishes authenticating, honors `--force` to bypass signup backoff, and runs `auth.logoutArgs` (`omi logout`) during `usegrunt apps clean`; Omi's hints also handle cookie banners, `DONE` completion, and 2-device limit recovery via `cli.builditomi.com/account`. Publish the full registry at `https://grunt.run/v4/registry.json` and sync it first (with one-time migration from v1–v3 caches) while keeping `/v3/registry.json` (for `0.10.26`–`0.10.27`), `/v2/registry.json`, and `/registry.json` (`/v1/registry`) compatible with older daemons (#290).

## 0.10.27 — 2026-11-28

- Fix Cloudflare Workers AI setup, which could never finish: Grunt's Squire client sees only the local Grunt vault, so setup now reads the Cloudflare API token from there (`usegrunt vault set cloudflare` or `GRUNT_VAULT_CLOUDFLARE_KEY`), calls Cloudflare directly to find the account and the Gemma 4 model, and keeps only the account ID in `cloudflare.json`. `GRUNT_CLOUDFLARE_ACCOUNT_ID` names the account for a Workers AI token that lists none (#294).
- Retire ended offers from routing and setup and persist provider account bans: published registry feeds now omit inactive and expired adapters in a validated `retired` list (advancing `published` deterministically when offers end), and the router, setup flows, wizard, and signup driver skip retired offers. Account-ban detection now also recognizes free-credit abuse and suspended, revoked, deactivated, or disabled accounts during availability checks, runtime routing, BeatAPI verification, and Squire browser signups, recording `refused-providers/<provider>.json` so banned providers stop routing and retrying signups across restarts until cleared with `usegrunt add <provider> --force` (with `usegrunt add opencode` now also supported) (#293).

## 0.10.26 — 2026-11-28

- Add Cloudflare Workers AI Gemma 4 26B A4B (`cloudflare`, `@cf/google/gemma-4-26b-a4b-it`) as an image and function-tool route on the user's own Cloudflare account. Setup uses a Cloudflare token already saved in Trusty Squire, with no browser step. A used daily Neuron allocation (HTTP 429 code 3036) rests the route until 00:00 UTC. Grunt does not check the account plan; on Workers Paid, usage past the free allocation is billed. Accept `null` for unchanged tool-call fields in streamed replies. The v1 and v2 registry feeds leave Cloudflare out, and local opt-in sources drop to weight 0.005 so they stay below every registry adapter (#288).
- Accept image input on Token Harbor (`deepseek-v4.1-flash:free`) and Runcrate (`deepseek-ai/DeepSeek-V4.1-Flash`), after live image-plus-function-tool checks on both free routes, so image requests with client tools no longer depend on Kilo alone. Publish the full registry at `https://grunt.run/v3/registry.json` and sync it first; `/v2/registry.json` and `/registry.json` keep image input only on Kilo so `usegrunt <= 0.10.25` still accepts them (#288).
- Promote four verified free OpenAI-compatible API providers (`exaone` / `k-exaone_v2.5`, `inferall` / `nvidia/nemotron-3-ultra-550b-a55b`, `anyapi` / `nvidia/nemotron-3.5-lightning:free`, and `orcarouter` / `tencent/hy4-preview-free`) into `declarative:openai` registry entries with first-party quota policies, and fix `declarative:openai` handling for `tool_calls: null` in responses and stream deltas, exact verified multi-subdomain Squire vault `allowed_hosts` (rejecting shared-parent wildcards and foreign domains), and OrcaRouter bare upstream model names attested by `x-orca-route` with `fallback=0` (#289).
- Keep historical images from blocking text-only routes: only an image in the newest user message or an unhandled tool result requires an image-capable adapter (returning HTTP 400 when none can handle the request's tools and modality), while older images pass to text-only adapters as `[image omitted]` placeholders (with filename or alt text when supplied) and image-capable adapters still receive original earlier images (#287).
- Keep top-level `/v1/status` and UI `poolState` non-exhausted (`idle` or `working`, with ready/exhausted route counts in detail) whenever at least one route can still serve requests, while preserving `provider_exhausted` compatibility for older daemons (#286).
- Append a free-plan-only rule to every Trusty Squire signup and account-check goal so automated drives never start a purchase, upgrade, or paid trial (#285).
- Pass `consentOperatorInboxOtp: true` when creating new Grunt embedded Trusty Squire signup sessions so email-verified signups can read inbox OTP codes by default (#284).

## 0.10.25 — 2026-11-28

- Allow Free-Pi's provider-granted bonus balances (`bonus_credits` and `bonus_wallet_credits`, such as return bonuses) while still requiring non-negative bonus counts, keeping purchased, premium, USD, and every other recognized wallet strictly at zero before and after inference, and failing closed on unknown spending controls (#282).
- Update Free-Pi's pinned client contract to `0.6.28` so routes stay active after Free-Pi raised its published latest and minimum client version (#281).
- Fix unattended device-code signups and post-signup availability probes: offer a supplied device code under the page's own code field label when an unattended drive is unsure (unblocking Omi CLI device sign-in), forward Free-Pi's device code facts (including `device_code`) through `setup()` into Trusty Squire's browser signup, and discard stale negative availability probes once a background signup succeeds so newly opened routes are probed immediately (#280).

## 0.10.24 — 2026-11-28

- Fix unattended registry signups: pass Grunt's isolated profile email to signup drives (including 100milionseek and Darus), run CAPTCHA auto-solve observations after unfinished turns, capture API keys shown in `<pre>` blocks or copy buttons via Squire `captureSource`, create dated Pollinations keys with budget filled, stop immediately when verification mail requires missing inbox consent, and log a durable one-line outcome for each background provider opening (#278).
- Harden the sandboxed `declarative:app` adapter from live corpus trials and add the Omi CLI (`omi`) adapter and quota policy, wire `usegrunt add` and the automatic pool to the effective synced registry, switch default registry sync to `https://grunt.run/v2/registry.json` with one-time pre-v2 cache migration, and keep `https://grunt.run/registry.json` (and `/v1/registry`) as a v1-compatible projection for older daemons (#277).

## 0.10.23 — 2026-11-28

- Move the packaged `grunt-status` Agent Skill into `dist/skills/grunt-status/SKILL.md` (declared in `package.json`'s `pi.skills` manifest) so `usegrunt update` on existing installations accepts the release archive without `vetArchive` rejecting top-level `package/skills/` paths, and add a packaging test that validates real `npm pack` output with `vetArchive`.

## 0.10.22 — 2026-11-28

- Reserve room inside the diagnostics journal's 50,000-row cap for the newest `request.start` and `request.finish` lifecycle markers (with a dedicated partial index), so `usegrunt observe` no longer drops new requests when incident events fill the journal (#273).
- Update `usegrunt status` to show the active provider and dispatched model for each in-flight route, the last successful route when idle, and per-provider state, usage, remaining quota, and separate cooldown and quota reset times (labeling local estimates clearly and leaving unknown balances unknown), and ship the `skills/grunt-status/SKILL.md` Agent Skill in the npm package (#272).
- Add Phase 1 of the generalized sandboxed declarative CLI app adapter (`declarative:app`) with isolated Linux/macOS sandboxes, npm/uv/archive installers, ACP client and oneshot execution support, browser-URL and device-code auth capture, `usegrunt apps <list|clean [<id>|--all]>` management commands, and setup/registry integration (#271).
- Deploy `grunt.run` and the static adapter registry (`registry.json` plus an identical static `/v1/registry` copy for older daemons) via GitHub Pages instead of Cloudflare Pages (#270).

## 0.10.21 — 2026-11-28

- Keep quota-limited and transiently failing provider keys during setup instead of deleting them, fall back to Kilo's anonymous free route when a saved Kilo token returns HTTP 401, stop re-signing up when a provider refuses or bans an account (cleared with `usegrunt add <provider> --force`), reuse verified saved Squire keys for Pollinations and BeatAPI, serialize and stage Zro vault/receipt updates safely, omit expired offers from the published registry, and mark `nous` inactive in the registry because `qwen/qwen4-max:free` is no longer free (#264).
- Add the local read-only `usegrunt ui` (`usegrunt dashboard`) web console showing live routes, token usage, reasoning-token breakdown, observed quota windows, and reset countdowns, with optional `--bind`/`--tailscale` session-token + QR access and `--snapshot` static offline HTML export (#268).
- Propagate structured pool states (`idle`, `working`, `switching`, `transient_error`, `provider_exhausted`, `globally_exhausted`) and provider failure details through `/v1/status` and API responses: distinguish short transient waits (HTTP 429 with `Retry-After` and `X-Grunt-Pool-State: transient_error` within 60 seconds) from global exhaustion (fail-fast HTTP 402 with `x-should-retry: false` and `error.code: "globally_exhausted"`), return HTTP 400 on local request refusals, and report `routable` alongside `probeFresh` in `/v1/status` (#267).

## 0.10.20 — 2026-11-27

- Remove the Fly gateway server, SQLite admin console, and Fly/Docker deployment files, and commit a synced `site/registry.json` so Cloudflare Pages serves `/registry.json` and `/v1/registry` directly (#265).
- Publish the static adapter registry on Cloudflare Pages with a `/v1/registry` rewrite, sync live registry hints into `registry/adapters.json`, and point daemon registry sync at `https://grunt.run/registry.json` with a raw GitHub fallback (#263).
- Send required anonymous usage telemetry (daily heartbeat, per-route totals and setup completion) straight to US PostHog instead of the Fly gateway. Every build uses a built-in public write-only project key. Setup states that telemetry is on and required. `GRUNT_FLEET_REPORTING` and `GRUNT_ADOPTION_REPORTING` no longer apply, and `/v1/observe` reports `config.telemetry`. A daily workflow adds `usegrunt` npm downloads to the same PostHog project (#262).
- Route using local observations and git adapter weights only, removing the remote registry score factor and `GET /scores` fetches from `RouteFeedback` (#261).
- Move operator scripts out of `ops/` to the private `grunt-ops` repository (#258).

## 0.10.19 — 2026-11-27

- Bundle `jsonc-parser`'s ESM entry into the standalone `dist/local/daemon.mjs` daemon so background source recovery and harness configuration run cleanly with zero `node_modules` and without `Cannot find module './impl/format'` failures.

## 0.10.18 — 2026-11-27

- Unpin `@trusty-squire/mcp` from prerelease `1.2.0-rc1` to `^1.2.0` and refresh compatible `1.x` updates on demand into Grunt's private runtime directory when embedded signup runs, with cooldown caching, strict version verification, and automatic fallback to the installed copy when offline or incompatible.
- Wire embedded provider signup directly to `@trusty-squire/mcp/signup` using Grunt's isolated browser profile and session store, writing captured API keys directly into Grunt's local vault and keeping browser sessions bound across multi-turn resumes (#256).
- Bundle the local background daemon into a standalone `daemon.mjs` with zero runtime `node_modules` dependencies and support Windows Task Scheduler logon services (#257).
- Preserve stable routing share for coding tools and audit live routing tiers and explicitly requested tool calls by provider (#255).
- Remove retired routing integrations and migrate legacy `milo` background services and drop-ins cleanly to `grunt` while preserving custom ports and overrides (#254).
- Enable free multimodal vision input through Kilo (#253).

## 0.10.17 — 2026-11-26

- Automatic inference can race one idle backup when the first provider stays silent for eight seconds. Grunt groups gateway and connection failures into one escalating cooldown, probes providers when cooldowns expire, and checks tool recovery separately so text requests can resume while tool calls are still on hold (#251).
- Provider idle timers stay active after inference starts, including during reasoning and tool output. Nous now streams replies through the Hermes bridge, which uses a shorter socket path to avoid startup failures on long paths (#249).
- Streamed tool turns can still switch providers before a short text preamble reaches the client. Once text has been sent, streams report mid-reply failures explicitly. Kilo discards buffered text from abandoned attempts before retrying (#248).
- Stream verified text incrementally on the Chat, Messages and Responses routes, cache provider preflight checks, and let the automatic pool keep up to ten coding-capable routes open by default (`GRUNT_MAX_OPEN_ROUTES` overrides this). OpenCode defaults to DeepSeek V4.1 Flash Free and Big Pickle (#247).
- Add free OpenAI-compatible providers through registry entries without a new npm release. Grunt checks the HTTPS origin, pinned model, cost, consent and promotion expiry before using these providers (#246).
- Add `usegrunt vault` to manage provider API keys stored on your machine. Grunt can use those keys to send requests directly to supported providers' approved HTTPS endpoints. Default setup still uses Trusty Squire egress as a fallback, and exporting a key from Squire requires explicit passkey approval (#245).
- Keep local diagnostic traces for failed, retried and output-limited requests longer under journal pressure. The recovery audit now reports terminal failures, their reasons and attempt timings (#250).
- Add read-only `usegrunt observe` with optional JSON output for in-flight and recent requests, provider attempts, route health and daemon configuration (#242).
- Show why routes were skipped, including missing login, expired promotions and retirement. Perch startup ignores ancestor `.claude/agents` directories the CLI does not read and gives a setup hint when its native login is missing (#241).
- Remove retired Freebuff and Apinex adapter code and trim local runtime dependencies. Legacy `milo` model requests still work. Use `GRUNT_BACKGROUND_ACCOUNT_ACQUISITION` and other `GRUNT_*` names for Grunt-era settings, whose `MILO_*` aliases were removed (#244).
- Operator: the live-upgrade controller pins the Adventure builder's CPU limit at exactly four CPUs (`cpu.max` `400000 100000`), now that the task limit is 2,048 (#243).

## 0.10.16 — 2026-11-25

- Fix parallel subagents all landing on one busy source when the availability cache was cold or half expired (seen as two subagents and the main agent all on Kilo while other free sources were ready). A first draw whose only ready source is busy now waits up to 3 s for pending checks of sources that would join the draw, so it can claim an idle one; fallbacks and bound tasks are unchanged. Availability probes now start the most promising sources first (recently positive, then never checked, then last denied) instead of letting dead sources take the four slots every 30 s. The local status rows gain `checkedAgoSeconds` and `routable` (fresh evidence only; `state` is unchanged).

## 0.10.15 — 2026-11-25

- Fix a conversation dying for good after an image. A tool result with an image (for example a Read of a PNG) set the image flag, no tool-capable source lists image input, and every later request failed at once with a misleading HTTP 429 while the image stayed in history. When no eligible source could take the image, each image block (in user content, tool results and history, on the Chat, Messages and Responses routes) is now replaced by a short deterministic text note with only its media type and size, and the request routes as text, so stuck sessions recover. Requests are unchanged when an eligible adapter lists image input (an image-capable source benched for no more than five minutes still keeps the image and answers a true 429). A request with an image that still reaches the router with no image-capable source now gets an invalid-request error (HTTP 400) instead of quota.

- Tool requests prefer sources that call tools natively, and the JSON bridge no longer says "Pi". Requests with function tools now draw a provider-native tool source on a first draw or fallback and use Mistral Vibe, Perch or Pollinations (the JSON-bridged sources) only when no native source is eligible, so a bridged model that once declined to use the Agent tool is no longer picked first. Weights, consent, quota, text-only and explicit requests, bound tasks and the parallel-subagent spreading are unchanged. The bridge prompt now tells the model that every listed tool can be called now, several at once, by the client's harness, and names no harness. Kilo's rotation leaves out `liquid/lfm-3-1.7b:free` (1.7B parameters; its card advises against agentic coding) for tool requests only.

## 0.10.14 — 2026-11-25

- Record how a reply ended, and stop treating a missing tool call as an answer. Successful attempts in the local diagnostics journal now carry a content-free ending: the provider's finish reason mapped to a fixed set (unknown values become `other`), whether the reply had tool calls, and reasoning tokens when reported, for Kilo, Reflection Beam, the free-API sources, the promotional stream sources, IFM and 100milionseek. Nothing new is uploaded to the fleet or registry. A reply whose finish reason says `tool_calls` or `function_call` but which holds no parsed call (for example Reflection Beam ending in a tool call with only text) is now an invalid sample (`response_tools`) that retries (Kilo asks once more) and fails over after a brief cooldown, instead of reaching the client as a finished text answer; text-only `stop` replies are unchanged and reply text is never parsed or altered.
- Add a private owner adoption dashboard (#213). It measures installations only from `GRUNT_ADOPTION_REPORTING=1` opt-in reports, counted from each installation's recorded consent hour; the hosted chat page and its routes are removed; the Kilo served model is now recorded in diagnostics.

## 0.10.13 — 2026-11-25

- IFM K2 Horizon now has the same routing weight as the other opt-in sources (0.01, was 0.001). It remains opt-in with its own manual data-sharing approval.

- Operator: the live-upgrade controller again pins the Adventure builder's CPU limit at exactly two CPUs (`cpu.max` `200000 100000`).

## 0.10.12 — 2026-11-25

- Stream IFM K2 Horizon replies (for liveness only; the client still gets one whole reply). A reasoning-heavy request needing more than 60 s was cut by the first-output deadline and benched the source for 15 minutes. Reasoning, answer and tool-call deltas now keep the deadlines satisfied (120 s first output, 60 s idle), the stream cap rises to 64 MiB for long replies, reasoning is still replayed on the next turn, and the shape refusals and request guard are unchanged. The shared SSE reader gains two optional hooks (a reasoning observer and a byte cap); other sources are unaffected.

- Operator: the live-upgrade controller now pins the Adventure builder's CPU limit at exactly eight CPUs (`cpu.max` `800000 100000`).

## 0.10.11 — 2026-11-25

- Fix IFM K2 Horizon failing with HTTP 422 on the first real request after a failover: IFM's gateway rejects any assistant turn that has text and no thinking field, and history from other sources has none. Every assistant turn now carries `reasoning_content` (remembered reasoning, else the empty string), only OpenAI chat fields are sent, tool schemas get unbacked `required` names dropped for the host's template, and a 400, 413 or 422 is a request-shape refusal that no longer benches the source for 15 minutes.

- Operator: the live-upgrade controller now pins the Adventure builder's CPU limit at exactly four CPUs (`cpu.max` `400000 100000`), matching the owner's raised limit, instead of two; any other value still refuses the upgrade.
- Tests: the router-loop and background-acquisition tests wait for the recovery pass to finish, with a bounded deadline, instead of a fixed 20 ms sleep and a 1 s default; no source change.

## 0.10.10 — 2026-11-25

- Kilo and Mistral Vibe replies that are empty, or cut off with no usable output, now fail over to another source; diagnostics record the failed attempt and backup admission (#223).
- Fail over to another source only when the first one's work can be replayed; a timed-out native agent turn no longer runs twice, and inference-only sources still fail over (#221).
- Add IFM K2 Horizon as an experimental local opt-in (`usegrunt add ifm`), lowest weight, outside the registry and default onboarding. It connects a key you stored yourself, stays off until its material data-sharing notice is approved, and says plainly that price, terms, retention, training and quality are unverified; a 205,019-token needle was retrieved on the Cerebras route, other hosts behind IFM were not tested at that size.
- Operator: make the provider scout finish what it qualifies. Unfinished researched, setup and integration candidates are requeued (63 of 81 researched rows and all genuine integration rows were orphaned), furthest-along first, with bounded backoff and a park after two reviews without new evidence; supervisor-blocked heads go back to the worker with a safe reason; the ledger gains `released`, `retired` and `excluded` statuses reconciled from the registry and owner decisions (idempotent `migrate`, backed up, never drops a row); discovery label rejections are `claimed` and get a verification pass; stale proofs are refreshed instead of demoting; failures name their stage; budgets reserve the release stages; discovery diffs public lists, seeks newer models and Chinese first-party sources. Admission policy is unchanged.
- Let the live upgrade accept an owner-approved opt-in source on one pool only (IFM K2 Horizon on the owner pool 8793, never the primary). The approval is a reviewed constant, the gate and the source-transition proof stay exact per pool, the launcher's opt-in list is pinned before anything is paused, and the source stays consent-deferred during the upgrade so its consent receipt and grant are installed afterwards.

## 0.10.9 — 2026-11-24

- Report hourly fleet diagnostics to the registry by default: counts of user attempts, failures, timeouts, quota errors and slow successes by route and release, under a per-install identity. Prompts, responses, paths and command output stay out. Set `GRUNT_FLEET_REPORTING=0` to turn it off; `GRUNT_SETUP_NO_DATA_SHARING=1` and custom registries also do (#219).
- Stop a cut-off tool call from poisoning a conversation. Every source reply now passes one gate: a tool call whose arguments are not one JSON object is never returned as complete (a reply that reached its output budget is reported as length-limited; any other is an invalid sample and the task continues on another source). Saved conversations that already hold such a call recover: unusable historical arguments are replaced by `{}` at request translation on all three routes, keeping each call's id, name and result, so no source refuses the history. A request that every tool-capable adapter refused locally is now answered as an invalid request (HTTP 400) with an honest message, instead of a quota wait (#216).

## 0.10.8 — 2026-11-24

- Honor caller output budgets: free routes no longer cap replies at 4,096 tokens; unspecified limits are omitted so the provider's own limit applies, and provider truncation is reported as length (#212).

- Fix a release stranded in `publishing` when GitHub lagged after the push. `ensurePullRequest` pushed the reviewed head and then compared the head SHA GitHub listed for the existing pull request; GitHub can keep listing the previous head for a few seconds, so the check failed (`release_not_advanced`, no detail) even though the push had succeeded, and the release stayed `publishing` until the builder advanced it again. The transport now re-reads that pull request by number, up to six times 1.5 s apart, before refusing, and a head that never converges is refused with a fixed detail ("does not yet show the pushed head; advance the release again") visible in the worker's release status.

## 0.10.7 — 2026-11-24

- Make 100milionseek survive its congestion. The provider's time to first token is p50 about 11 s and p95 about 48 s at about 28 tokens/s, and it answers non-streaming calls with 502/503 after 14-19 s, connection resets or a Cloudflare 524 at about 125 s; Grunt adds under a second. The adapter now requests a streamed reply (`stream: true`, `stream_options.include_usage`) purely as a liveness signal and still returns one whole, identically shaped reply: content, reasoning (progress only, never returned), tool-call fragments reassembled by index, finish reason and usage, validated as before (model attribution, tool schemas, unique call ids, output budget, zero charge). It uses the first-output deadline with per-source limits (new optional `Source.firstOutputMs` and `idleMs`): 90 s to first output, 45 s of silence afterwards, 5 minutes overall (was 180 s), so a stalled request fails over early and a healthy-but-slow one is not killed. A stream without usage is accepted with unknown token counts; a provider that answers with one JSON body is parsed as before. Squire's egress proxy streams response bodies as they arrive (`executeStream`, no buffering), so the grant path is unaffected.
- Add a per-source slow-upstream cooldown policy (`Source.slowUpstream`, opt-in; 100milionseek uses it). HTTP 502/503/504/524, connection resets, cut streams and output-deadline timeouts without a Retry-After bench the source for 30 minutes, doubling per consecutive slow failure (of any of those kinds) to the existing 2 hour back-off cap, instead of the default 15 minutes that only doubles on identical repeats; a success resets the count and a provider Retry-After still wins. Retirement (5 identical failures, half-open trials) is unchanged.
- Cache 100milionseek's `/api/status` and `/v1/models` entitlement check for 60 seconds (about 0.7 s per request); a failed completion, a failed check or a changed grant discards it, and quota exhaustion is never cached.

## 0.10.6 — 2026-11-24

- Fix concurrent tasks drawing the same idle source. A pick only became visibly busy once its attempt started, and a fallback awaits its handoff (git status and diff in a checkout) in between, so tasks falling back together could all draw one idle source while others stayed idle. A draw now claims its source in the same tick, before any await, and holds the claim until the attempt ends (success, failure, cancellation) or the selection is dropped; the idle filter counts claims. Tasks starting together spread over distinct idle sources, and with fewer idle sources than tasks they share as before. Stickiness, weights, explicit models, handoff, cooldowns, retry hints, half-open trials and the pending-admission wait are unchanged. Tests also pin that `request_*` refusals never lower a source's routing weight, reliability, feedback or persisted history; a slow, partly failing source such as 100milionseek keeps its low weight only from real latency and upstream failures.

## 0.10.5 — 2026-11-24

- Fix a fallback sharing a source another task was using while idle sources existed. After a source failed (for example a 529), the next pick drew only from sources whose admission metadata was fresh, so idle sources whose metadata had expired were left out and the fallback landed on a busy one (in a live test, four parallel subagents ended up on three sources). A fallback now waits for the pending metadata checks (each bounded at five seconds) and prefers an idle source, like a first draw, and only shares a busy source when no idle one remains. A healthy bound task still keeps its source, busy or not; weights, handoff, cooldowns, half-open trials and explicit-model routing are unchanged.

## 0.10.4 — 2026-11-24

- Operator: the provider scout runs every four hours (01:00, 05:00, 09:00, 13:00, 17:00 and 21:00 America/New_York) instead of twice daily; the live upgrade's scout-window warning follows the new schedule.
- Fix Claude Code's tools being refused locally by every adapter that validates tool schemas (100milionseek, Pollinations, Reflection Beam, Kilo, BeatAPI, Free-Pi, Perch). Claude Code 2.1.x tags each tool schema `"$schema": "https://json-schema.org/draft/2020-12/schema"`, which the default Ajv class (draft-07 only) throws on, so the whole request was refused before any provider was contacted. Schemas are now compiled with the Ajv class of their declared dialect (draft-07 or none, 2019-09, 2020-12; other drafts are still refused), the schema is forwarded to the provider unchanged, and `format` and unknown keywords are annotations as the specification says (they previously refused `"format": "uri"` and any vendor extension). Returned tool-call arguments are still checked against the schema; the Freebuff and Mistral Vibe JSON bridges, which used to fall back to accepting any arguments when a schema did not compile, now enforce it. An unusable tool schema is refused as `request_tool_schema` instead of the broader `request_tools`, and still never counts against the source. Tests replay a recorded Claude Code 2.1.331 request set (all tools, a tool-result turn and a ToolSearch `tool_reference` turn).
- Operator: make the one-command live upgrade much faster. The controller no longer waits up to 6 hours for the daemon's own registry refresh: before staging and any pause it writes the approved public registry into `~/.config/milo/registry.json` itself, through the installed runtime's own `RegistrySync` (same validator, newer-publication rule, canonical shape and atomic write; the public ETag is kept so a later normal refresh writes the same bytes), keeps the old bytes in the attempt directory and records the change in the receipt. Running daemons hold the registry in memory, so nothing re-routes until the planned restart. If the cache is rewritten meanwhile the public registry is fetched once more and the write retried once, then the attempt gives up cleanly with nothing staged. Every other check, and the npm == CI artifact == clean-build proof, is unchanged.
- Operator: `--end-cycle` now ends a builder cycle that is at least 120 seconds old by default (was 900; `--end-cycle-min-age` still overrides it).

## 0.10.3 — 2026-11-24

- Fix tool conversations stalling on HTTP 429 "No tool-capable adapter": a Claude Code user message that held tool results plus text (system reminders, edited-file notices, queued commands) was decoded as the text first, so every tool bridge (Kilo, Reflection Beam, Mistral Vibe, Pollinations, 100milionseek, Perch, BeatAPI, Free-Pi) refused the conversation. Tool results now come first, then the text. Parallel Responses `function_call` items form one assistant turn and message items between a call and its output wait until after the outputs.
- Make route retirement follow provider health. Local request-shape refusals (`request_*`, including the tool-bridge conversation check) no longer count toward retirement, set a cooldown or mark the source in error; HTTP 5xx replies with a Retry-After hint are cooldowns that never retire a route; a retired route reopens for one real request after 15 minutes (doubling to 4 hours on each failed trial) instead of waiting for the daily check. Quota behavior is unchanged. A route's first retirement wait is now 15 minutes rather than up to 2 hours.
- Operator: the live upgrade accepts a publish run whose `build` job passed and whose package artifact survives even if the run failed at its final registry check (npm can accept an upload and stay invisible for minutes); the npm tarball, that artifact and a clean build must still be byte-identical. The publish workflow now waits up to 15 minutes for npm instead of 5.

## 0.10.2 — 2026-11-24

- Fix execution-host releases that could never prepare once a release branch was more than 256 commits ahead of the public base. The private-file screen no longer refuses long histories: it checks the head tree plus every path added anywhere in the new range in one `git log` pass (about 3 s for 10,000 commits instead of about 70 s for one `ls-tree` per commit), so a private path added and removed deep in history is still refused. The limit is now a bound on the commit count, default 10000, set with the optional host-policy field `publication.maxScreenedCommits` (1 to 100000). A policy without the field keeps exactly the same policy digest, so no policy change or re-pinning is needed. Path-list output from these Git calls may be up to 64 MiB instead of 1 MiB.
- Say why a release was refused: a prepare, advance or review that the host rejects for a fixed host reason (long history, detached `HEAD`, request not matching the committed head, private-looking paths, a dirty or base-less checkout) now adds `lastRequestDetail` to the worker-visible release status. Filesystem, Git and GitHub errors are still not echoed.
- Operator: make the planned-pause live upgrade the one-command path for the Amazing Adventure host (`ops/live-upgrade`, `python3 ops/live-upgrade/upgrade.py --version X.Y.Z`): the release is tied to its CI artifact and a clean build, the helpers are copied and sealed per attempt with the version pair derived from the installed runtime, an optional owner-authorized `--end-cycle` ends a long cycle, and `status`/`verify` replace the hand-run poll and success scripts (which compared the status schema number with the package version). The 0.9.x Pi staging helpers in `ops/adventure-execution` are removed.
- Setup prints the opt-in launch command for each connected coding tool, and `usegrunt status` repeats them, using the real configured paths.
- The Claude Code profile blanks `ANTHROPIC_API_KEY`: Claude Code sent an exported key as `x-api-key` beside the placeholder token, so a real key reached grunt. Rerun `usegrunt setup` to rewrite the profile.

## 0.10.1 — 2026-11-24

- Use the native DeepSeek output budget in Grunt-managed Pi profiles, pass the caller's budget through to Zro, and preserve Zro's finish reason so Pi can detect a truncated reply.

## 0.10.0 — 2026-11-24

- **Breaking for Pi users:** remove Grunt's built-in subworkers, Pi background jobs and execution checkpoints. Pi is no longer a parallel or agentic platform for Grunt. Parallelism and background work now come from the harness: Claude Code, Codex and OpenCode native subagents and background tasks run through Grunt as ordinary routed requests, and those are the supported way to work in parallel. Pi has no subagents, so Pi users lose parallel workers, managed background command jobs and saved task checkpoints.
- Removed: proposal and tool-using workers, the `/v1/workers/*` routes, `usegrunt workers ...`, `usegrunt jobs ...`, the Pi tools `grunt_delegate`, `grunt_spawn`, `grunt_coordinate`, `grunt_worker_*`, `grunt_job_*`, `grunt_checkpoint_*`, `grunt_verify_release*` and `grunt_release_*`, the `GRUNT_JOBS_STATE_DIR` and `GRUNT_CHECKPOINT_STATE_DIR` settings, the worker daemon slots in `/v1/status`, worker-only routing paths, and the `checkpoint` diagnostic stage and `workOperation` field. The `Sources.setWorkerRegistry` alias is gone; use `setChainRegistry`. See [removed subworkers](docs/reference.md#subworkers-removed) and [removed jobs and checkpoints](docs/reference.md#background-jobs-checkpoints-and-pi-release-tools-removed).
- Keep old clients and launch lines from crashing: `/v1/workers/*` answers HTTP 410 with a removal message, `usegrunt workers` and `usegrunt jobs` exit 1 with a notice, and the Pi extension still loads from `execution-pi.js` or `worker-pi.js` and accepts and ignores `--grunt-agent-workers`, `--grunt-worker-port`, `--grunt-background-jobs`, `--grunt-checkpoints` and `--grunt-publication`. It registers no tools.
- Keep the operator-owned execution host (`usegrunt execution-host`), its read-only channel manifest, release verification broker, publication queue and `loadExecutionHostChannels` for harness-native release clients. The host no longer needs a reviewer: Grunt reviews its own releases, and the builder records the outcome with a new `review-record` channel request (`{id, head, gitTree, verdict, summary}`, summary at most 2000 characters). The host records it as `source: "builder"` evidence only if the commit and tree match the candidate it verified, then moves the release to `ready` or blocks it on `changes_requested`. Every other gate is unchanged, and nothing else from a review is stored. Existing host policies and records keep working; `publication.reviewPaths` is still required but unused.
- Leave state retained by earlier versions (`worker-retention/` and `workers/` in the config directory, `~/.cache/grunt/jobs`, `~/.cache/grunt/checkpoints`) untouched; Grunt no longer reads, applies or discards it.
- Configure Claude Code, Codex and OpenCode for native subagents. Setup writes Grunt-owned opt-in files and never touches your defaults: `grunt.settings.json` for Claude Code (use with `--settings`; maps the `sonnet`, `haiku` and `opus` aliases and `CLAUDE_CODE_SUBAGENT_MODEL` to `grunt`), `grunt.config.toml` for Codex (turns off the unsupported hosted `web_search` tool), and `grunt.opencode.json` for OpenCode (use with `OPENCODE_CONFIG`; sets `model` and `small_model` to `grunt`, and the provider now declares `tool_call` and its limits). See the [harness sections of the reference](docs/reference.md).
- Show Claude Code builder sessions, including their subagents, in the Amazing Adventure activity feed (`GRUNT_ADVENTURE_SESSION_FORMAT` or `sessionFormat`; Pi stays the default). Prompts, tool input and output, thinking and paths are never read into the feed.

## 0.9.12 — 2026-11-23

- Return to the main line after 0.9.11, which was cut from the reviewed maintenance branch. This release therefore includes the writable registry, feedback-driven routing and daily route-count reporting from #175 (counts only: no prompts, responses or keys).
- Keep an orchestrator's task and source when a harness reports a finished subagent. Codex (`<subagent_notification>`) and Claude Code (`<task-notification>`) send these as new user messages, which gave the task a new key and a fresh random source after every subagent with no failure behind it. A message made only of such notices no longer counts as a new user turn; the model still sees them, and real text mixed with a notice still does.
- Answer a request with an unsupported tool type, such as Codex's default `web_search`, with HTTP 400 naming the type. Before, every source refused it, each went into a cooldown of about fifteen minutes, and the client got a 429 "No tool-capable adapter" quota error. No source is tried or put in cooldown now; see the [tool contract](docs/reference.md#use-grunt-as-your-harnesss-model).
- Keep weighted, sticky routing when a managed pool preserves a source with no registry entry, such as an earlier FreeLLMAPI route. Before, one such source made the daemon fall back to a fixed first-success chain, so it was tried first on every request. It now runs only when named as a model or after every routed source fails, and the daemon logs one line naming it. Explicit `GRUNT_SOURCES` lists keep their chosen order.
- Label a task's first source pick `weighted` in diagnostics. Before, every first draw was recorded as `sticky`.
- Reuse working vault keys before provisioning Zro, Token Harbor or Runcrate access, including when other saved keys fail. See the [setup reference](docs/reference.md#free-api-and-account-setup) for selection and failure handling.
- Report provider refusal details and Runcrate's actual setup failure. Zro readiness now checks chat access; see [source admission](docs/reference.md#sources-and-app-sessions).
- Write the registry through the gateway: anyone who can push to `bananaman614305/grunt` sends `PUT`/`DELETE /v1/registry/entries/{id}` with their own GitHub token, and the entry publishes at once with its signup hints, which a written signup must include. Providers without a shipped adapter go in a new `candidates` list that clients ignore. `GET /v1/registry/instructions` is an always-current guide for agents that add to the registry.
- Routers send daily per-route counts to the registry by default (no prompts, responses, keys or provider error text). The registry turns them into a decaying 0–100 liveliness score at `GET /v1/registry/scores`, and the scores now weight each router's draw. A newer publication un-retires only the routes whose entry changed.
- Squire's signup `store` is derived from the vault service Grunt checks; the registry no longer carries a `capture` field. Deployments check that `GET /v1/registry` returns 200.

## 0.9.11 — 2026-11-23

- Make offline workload deadlines explicit and reproducible; packaging checks retain verified outcomes on loaded hosts without changing live request deadlines.
- Bundle the reviewed public registry publication and preserve the shipped BeatAPI capture default, so normal startup refresh retains existing retirement and backoff state.
- Support verified publication from the exact `release/0.9-reviewed` maintenance branch alongside `main`, retaining stable-version and tested-archive checks.
- Package the existing retired-source receipt compatibility, negative-availability caching and workload-scoped routing evidence fixes on the reviewed maintenance line.

## 0.9.10 — 2026-11-22

- Preserve automatic source discovery when an existing managed receipt still names a retired provider. The receipt stays unchanged and retired providers remain disabled.

## [0.9.9] - 2026-11-22

- Suppress repeated negative non-quota availability checks across routing, model-list and configured-access paths for thirty seconds. Preserve fresh completion guards, explicit recovery and absolute local or persisted quota reset deadlines.
- Keep performance weights within the requested workload until enough matching observations exist, while retaining existing failure-cost penalties and safe continuation boundaries. Add an offline mixed-workload replay.
- Treat removed Clixad selections as retired so older source lists remain usable, explicit requests cannot silently select another provider, and stale setup cannot reprovision it.

## [0.9.8] - 2026-11-23

- Remove Clixad. Its free model spends account credits that come only from surveys, offers or purchases, none of which Grunt does, so setup no longer offers, installs or routes it. The remaining experimental sources share the 0.2 weight equally.
- On Linux, setup enables lingering for the user so the local daemon keeps running after logout and starts at boot, and re-running setup re-enables an existing service. If lingering is refused, setup prints `loginctl enable-linger`.
- Setup stops foreground provider jobs once one route is verified and a real request through model `grunt` answers, then finishes coding-tool configuration and Squire bootstrap. Rows it did not reach show `background`; the daemon's existing route pass opens them once setup releases its session, and `usegrunt status` shows the route being signed up as connecting.
- Setup never hands a browser to the person: no localhost approval links and no "Finished verifying?" prompt. A signup that needs the person is skipped and the next one runs; the signup driver no longer gets `operate_share`.
- Anonymous OpenCode is checked right after anonymous Kilo, before any signup, so its row matches what its free-model check found instead of waiting behind BeatAPI.
- Arrow keys pressed while the setup table is live no longer print `^[OA` into it.
- Pi setup accepts a group-writable `~/.pi/agent` (the umask 002 default), and a Pi configuration refusal names its cause instead of "setup failed".

## [0.9.7] - 2026-11-22

- Preserve hourly runtime measurements beyond raw-event pruning, with explicit coverage, loss counts, latency histogram bounds and trusted runtime-version attribution.
- Measure managed job, checkpoint and host verification stages without recording commands, prompts or output, while distinguishing waiting, reuse and duplicate work.
- Coalesce overlapping BeatAPI and Darus access checks with independent cancellation and fresh subsequent validation; keep BeatAPI post-inference balance checks separate.
- Add reproducible offline workload, fallback-replay and metadata benchmarks with acceptance checks, failure-inclusive throughput, bounded concurrency and implementation fingerprints. Support source-free installed runtime packages.
- Add a separately scheduled read-only efficiency collector for existing runtimes and safe failure-stage diagnostics for Mistral Vibe and Pollinations.

- Remove signup stops that blocked no payment, key change or secret. The fallback operator's calls queue instead of stopping at 24, and it may answer with Squire's fixed answers, type into any observed field except a password, pass its own facts, solve CAPTCHAs, navigate web pages, press keys and sign in with Google or GitHub OAuth. Consent, terms, account, done and phone words no longer block a choice; payment and key-change words still do.
- A provider refusal drops only that provider. CAPTCHA, email-verification and phone mentions, Zro's terms page and an operator timeout no longer end a signup, and background signups drive again instead of dropping. Squire's drive is told to use its own verification tools.
- BeatAPI, CrowLLM, Kenari and Numes accept keys with extra hosts after their API host. The daemon applies setup's default data-sharing approval before acquiring a provider, honoring the GRUNT_SETUP_NO_DATA_SHARING opt-out. Promotional signup no longer pre-checks the promotion window; the live free check still gates the saved grant.
- When several vault keys match Aperture, CrowLLM, Darus, Gödel, Kenari, 100milionseek, Numes, Fikra or Openference, setup uses the first whose grant passes the provider's free check instead of stopping. These providers, plus BeatAPI and Perch, no longer refuse background setup; BeatAPI and Perch keep their earlier receipt after a failed refresh in every mode. Free-Pi, Nous and interactive CLIs still need a foreground terminal.

## [0.9.6] - 2026-11-21

- Detect stalled Openference streams using meaningful content, reasoning and tool-fragment progress, while retaining complete-response validation and existing nonstreaming deadlines.
- Share overlapping Numes and Pollinations access checks with independent caller cancellation and fresh evidence for later dispatches.
- Reclaim idle Grunt-owned OpenCode servers and their owned process groups without interrupting active requests, clearing model cooldowns or recycling external servers.
- Reconsider slow automatic Pi-tool continuations only when repeated recent observations support a substantial improvement after context-transfer costs. Preserve explicit provider choices and native agent sessions.
- Reduce verification overhead with bounded parallel file hashing, within-capture artifact deduplication and one fresh capture per distinct release-plan artifact set.
- Persist private project/session coordination plans and admission intent across frontend restarts, requiring reconciliation of uncertain work before further dispatch.
- Add offline, result-checked runtime and verification benchmarks for matched local comparisons.

## [0.9.5] - 2026-11-21

- When a Kilo model is rate-limited (HTTP 429), returns a server error (5xx) or answers as another model, try Kilo's other free models from its live catalog: Particle-1 first, then Reflection Beam, then the rest in catalog order. An anonymous Kilo model can now drive signups whenever any of them has headroom. Router aliases are never used, the model that answered last goes first, and a timeout still ends the turn without switching. When rotation exhausts the free models, report quota with the earliest refill only if all returned 429; otherwise report the last non-quota failure and hand over to the next route.
- Extend the Kilo data-sharing policy to every free Kilo model. It is now an explicit policy, still accepted by default without a prompt, so `GRUNT_SETUP_NO_DATA_SHARING=1` turns Kilo off.
- Have the daemon renew changed policy approvals at start without prompting, logging `Data sharing on: ...` for the renewed providers, so updating keeps already-approved routes on.
- Clear Kilo quota cooldowns saved by earlier releases once, so rotation can run right after the upgrade. This moves the routing-history database to version 2; 0.9.4 and earlier cannot open it after the upgrade.
- Add optional registry `hints` (synced with the registry) and `capture` (shipped only) fields. Setup places a provider's hints in Squire's drive goal before the safety rules and passes its capture as the drive's `store`, so the drive can store a revealed key without a driver model. Pass a one-time device code to the drive as a supplied value (Free-Pi).

## [0.9.4] - 2026-11-21

- When the routed signup driver has no model, try every OpenCode free model, then Pi's free models, before Squire's drive runs alone. A driver that already acted hands the same signup session to the next one; a timeout fails that signup without switching.
- Block signup buttons that regenerate or roll an existing key.
- Start the signup pass immediately when fewer than two routes stay open and an untried recommended route remains.

## [0.9.3] - 2026-11-21

- Let the OpenCode CLI drive signups when no routed driver has a model, in setup and in the daemon, including mid-signup takeover.
- Accept provider data-sharing policies by default during setup without prompting; `GRUNT_SETUP_NO_DATA_SHARING=1` still opts out.
- Make signup refusals name what is allowed (offered option keys, Grunt-supplied values, refs from the latest observation), and stop blocking providers' own "secret" key controls.

## [0.9.2] - 2026-11-20

- Retry routing-history commits within a bounded wait when a sibling reader holds the database, preserving atomic observations without replaying writes.
- Show restored quota and backoff deadlines for mixed legacy and registry source pools without changing legacy fallback order.
- Allow operators to disable background account acquisition while keeping registry refresh, existing sources and access maintenance active.
- Open routes from the registry in the daemon ([router](docs/router.md)): a background pass after every six-hourly registry sync signs up recommended routes best-first, one at a time, until six are open, with the first open tool-capable route driving the rest. Add adaptive back-off and retirement for repeatedly failing routes. Accept the scout's optional `fit`, `status` and `expires` registry fields, and hot-add newly listed shipped adapters in the automatic pool.
- Let the fallback signup operator type and pass the values Grunt supplies (plan, key or project name, and the Squire-connected email into email fields). After Squire reports a signup complete, answer the operator with a final stop instead of replaying the stale page.
- Fail fast on OpenCode's free usage limit, in both the serve and CLI paths, and cool down the whole OpenCode model pool until its reset. Upgrade the anonymous OpenCode setup operator to the first account route that passes the tool-call probe.

## [0.9.1] - 2026-11-20

- Let the execution host use an existing pinned Git configuration with hooks disabled at `/dev/null`. Continue rejecting custom hooks, included configuration and changed configuration bytes.

## [0.9.0] - 2026-11-20

- Coordinate a main coding agent and two independent workers with explicit ownership, dependency deferral and local capacity awareness. Preserve completed coordination summaries after shared batch eviction.
- Retain private workload-specific routing performance and repeated-failure backoff across restarts while preserving provider reset hints, quota waits and fresh access checks.
- Deduplicate unchanged verification jobs and reuse recent successful scoped results. Keep required release checks in isolated host execution with authenticated receipts bound to exact inputs and artifacts.
- Save private task checkpoints and focused handoffs with requirement retention, revision checks and stale-file detection. Reconcile pending work before repeating it.
- Add an opt-in trusted publication host: independent Grunt review, authenticated checks, exact tested-tree merging and verified GitHub Pages artifacts. Keep signing keys, credentials and release authority outside worker mounts.

## [0.8.4] - 2026-11-20

- Keep Openference's existing stream-validation cooldown while retaining redacted failure-stage diagnostics. Preserve HTTP header status on transport events without activating the router's separate short-cooldown policy for invalid tool replies.

## [0.8.3] - 2026-11-20

- Distinguish Openference stream reads, SSE/JSON format, incomplete replies, tool validation and cleanup in redacted diagnostics. Preserve error codes and successful responses when reader cancellation cleanup fails; display fixed reason labels in admin traces.

## [0.8.2] - 2026-11-20

- Add verified 100milionseek DeepSeek V4.1 Flash to standard Squire setup with a guarded recurring allowance and the approved 198,000-token input exception.
- Offer Free-Pi DeepSeek for explicitly reviewed public requests after affirmative consent to its coding-trace sale terms. Keep maintenance metadata-only and reject paid wallets, unapproved models and unsupported tool histories.
- Make anonymous Reflection Beam part of the ordinary pool, retain explicit provider additions across managed updates, and provide a pinned private Antseed installer for experimental opt-in use.
- Coordinate staggered daily maintenance across sibling runtimes without overwriting another process's results or overlapping provider checks.
- Keep unfinished scout qualification in the queue, preserve owner exclusions and approval holds, and deduplicate provider identities across repeated searches.

## [0.8.1] - 2026-11-20

- Keep owner diagnostics uploading when Grunt skips a source that requires approved public context. Use the same bounded routing-reason vocabulary in the local recorder, collector and admin API while continuing to reject arbitrary text.

## [0.8.0] - 2026-11-20

- Delegate independent implementation to two opt-in tool-using free-pool workers while the main agent continues. Keep edits in private project snapshots, preserve artifacts through quota failures and restarts, and review/apply changes through the parent interface with ownership, conflict and recovery checks.
- Run opt-in background jobs in Pi with bounded output, cancellation, event-driven waits and safe progress snapshots. Keep command approval explicit and interrupt jobs at session shutdown without replaying them.
- Pass reported streaming token counts through to coding interfaces, and reduce managed Pi working context to 65,536 tokens. Migrate only recognized local profiles while preserving custom settings and ports.
- Route from bounded eligibility snapshots and measured provider performance while retaining fresh selected-provider billing, consent and free-access checks.
- Show observed work categories, Adventure subworkers, successful checks and published-build receipts in the owner overview. Preserve unknown history and distinguish client requests from worker requests in diagnostics.
- Add a staged owner-runner upgrade and checkpoint gate that preserve active project work. Worker commands require verified Linux namespace and resource limits; dependency access uses sanitized private copies, and unsupported command environments fail closed.

## [0.7.28] - 2026-11-20

- Distinguish Clixad native-output framing, invalid JSON and caller-envelope failures in diagnostics without exposing reply content, retrying inference or changing acceptance and billing guards.

## [0.7.27] - 2026-11-20

- Keep the shared tool bridge usable when providers reuse a call ID in separate completed turns, including Mistral Vibe. Preserve exact historical results and continue rejecting duplicate pending calls, orphan results and incomplete histories.

## [0.7.26] - 2026-11-20

- Keep Kilo usable after switching providers that reuse tool-call IDs in separate completed turns. Normalize those historical IDs without changing their results, and distinguish tool schema errors from malformed or incomplete tool histories in diagnostics.

## [0.7.25] - 2026-11-20

- Explain local Kilo request-size, body and tool-schema refusals in diagnostic traces, and keep Clixad wallet checks read-only instead of claiming rewards.

- Keep diagnostics recording when two local Grunt processes initialize the shared log together, using a bounded wait for SQLite startup contention.

- Add Aperture's free ERNIE 5.5 Flash Preview route to automatic Squire setup, worker routing and maintenance. Require an authenticated Free account and zero-priced exact model before every request; track daily quotas separately from upstream throttling.

## [0.7.24] - 2026-11-20

- Add Darus Gateway DeepSeek V4.1 Flash 1017 to automatic Squire setup, workers and maintenance. Verify its daily free allowance and Protect Balance before every request, preserve midnight UTC quota resets, and use native non-streamed responses for tools and token accounting.

## [0.7.23] - 2026-11-20

- Add live-qualified Fikra and Openference DeepSeek free routes to automatic Squire onboarding, worker routing and daily maintenance. Keep zero-price and expiry checks, skip closed Fikra signups, and accept Squire's normal provider-domain host defaults when reusing keys.

## [0.7.22] - 2026-11-20

- Add optional Squire setup and pinned free DeepSeek adapters for Fikra and Openference, with price checks, promotion expiry, token accounting and streamed native tools. Keep both outside default onboarding while live account qualification is pending; restrict Openference to explicit interactive tests pending unattended-use permission.

## [0.7.21] - 2026-11-20

- Add optional CrowLLM setup through Squire for the zero-price GLM 5.3 Flash route, with current price checks before inference. Keep it outside default onboarding while live qualification remains incomplete.

## [0.7.20] - 2026-11-19

- Add Gödel Machines DeepSeek V4.1 Flash to automatic setup. Routing verifies the dedicated Free Key before inference and requires an explicit public-context request.

## [0.7.19] - 2026-11-19

- Prefer the verified Numes DeepSeek V4.1 Flash free route when its exact endpoint is available and its data-sharing policy is approved. Use the existing free GLM 5.3 Flash route when DeepSeek is unavailable.

## [0.7.18] - 2026-11-19

### Added

- Include documented free allowances, rate limits and refill schedules for the entire free pool in local status and the owner dashboard.

### Changed

- Learn quota retry timing from Nous and Vikey responses, and show Vikey's advertised seller limits.
- Use Kenari's UTC midnight cutoff for confirmed daily exhaustion without a Retry-After hint. Give verified Numes capacity errors a short backoff.

## [0.7.17] - 2026-11-19

### Fixed

- Let Token Harbor's weekly allowance reset replace an expired short request cooldown when the allowance endpoint had been temporarily unavailable.

## [0.7.16] - 2026-11-19

### Changed

- Use Token Harbor's account allowance dates to schedule retries after free credits run out, and show the current window in owner diagnostics.
- Retry Clixad at midnight UTC when its wallet confirms that the daily free allowance is exhausted.
- Include a retry time when routing first discovers that the free pool is exhausted.

## [0.7.15] - 2026-11-19

### Fixed

- Include explicitly enabled Vikey and Reflection Beam sources and subworker status in the owner dashboard.
- Show Token Harbor's exhausted free allowance as rate limited and update the status when access returns.
- Allow Mistral Vibe to finish after a second assistant history entry while keeping native tools disabled and enforcing the total output budget.

## [0.7.14] - 2026-11-19

### Added

- Add opt-in access to AntSeed Vikey DeepSeek and Reflection Beam with zero-price checks. Both can participate in automatic routing and subworker routing when explicitly enabled.

## [0.7.13] - 2026-11-18

### Added

- Add GLM 5.3 Flash to BeatAPI's free rotation after setup verifies both models. DeepSeek and GLM share one request cooldown and the same zero-charge account checks. Existing DeepSeek-only setups can enable both with `usegrunt add beatapi`.

## [0.7.12] - 2026-11-18

### Changed

- Turn on data sharing for Nous and Kenari by default. Setup no longer asks; it prints one line naming them and the opt-out `GRUNT_SETUP_NO_DATA_SHARING=1`, which also removes their saved consent.
- Fit the setup status table to the terminal width. Below 80 columns it drops the type column and cuts each row to one line, so redraws no longer overwrite each other on phone terminals. Other output is held until the table is final, and setup ends with a short summary.
- Never print the Nous device login link. Squire's browser approves it; if it cannot, the table shows "needs you (Nous login)" and Hermes stops instead of waiting for the code to expire.
- Show waiting for setup sources queued behind a setup worker or the browser limit, waiting (retry) for sources moved to the second pass, and mark the source that drives the other signups as ready · operator.

## [0.7.11] - 2026-11-18

### Added

- Add Numes GLM 5.3 Flash to the automatic free pool. Grunt uses a dedicated Squire key with a zero spending cap, pins the free model with zero price ceilings, and verifies the model and reported charge on each reply.

## [0.7.10] - 2026-11-18

### Added

- Add Kenari's free ERNIE 5.5 Flash to the default provider pool. Grunt uses the exact free route, checks that it still supports native tools, and honors provider quota delays when switching sources. Setup reuses a verified Squire grant or connects the account after grouped data-sharing approval.

## [0.7.9] - 2026-11-18

### Changed

- Choose the setup harness before provider signups, and check anonymous access first. With no usable anonymous model, setup tries a browser-only signup, verifies the new source with a tool call, then switches to the harness.
- Keep provider signups alive when the browser agent reports low confidence. Setup mounts a temporary, restricted Squire MCP server in the selected harness so it can recover the same browser session.
- Preserve existing OpenCode JSONC configuration. Signup MCP configuration is temporary.
- Show short reasons for Claude quota and harness timeout failures.

### Fixed

- Accept required free-signup terms through offered answers or visible buttons and checkboxes, including aliased labels. Paid controls, account switches and optional consent stay blocked.

## [0.7.8] - 2026-11-18

### Added

- Route requests to Nous Portal's free Qwen4 Max model through the official Hermes subscription proxy. Setup groups the data-sharing approval with the other free sources, then shows one device login link. Other providers continue setting up while Nous waits for approval.

### Changed

- Let vetted providers require explicit data-sharing approval in one grouped setup prompt.
- Advance multiple qualified providers through scouting and preserve unfinished candidates for later runs.

### Fixed

- Honor provider retry windows on upstream failures and quota cooldowns observed during maintenance while continuing to fall back within the current request.
- Show safe validation and native stop details for failed Clixad, Kilo, and Mistral Vibe attempts in the owner request trace.

## [0.7.7] - 2026-11-18

### Added

- Delegate up to two tasks alongside the main coding agent using the local Grunt daemon. Connect Pi, OpenCode, Codex or Claude Code, or run jobs directly from the terminal.
- Show active, queued and recent subworkers in the owner overview, and include lifetime usage totals across sources.

## [0.7.6] - 2026-11-17

### Fixed

- Keep the project uptime monitor from marking an active shell tool as stalled while its start event is buffered in the runner log.

## [0.7.5] - 2026-11-17

### Added

- Measure active project work and downtime in the owner overview over the last 24 hours and seven days. Label provider waits and retain measured coverage across publisher restarts.

## [0.7.4] - 2026-11-17

### Added

- Show recent project milestones and Grunt's checkpoint plan beside live work on the owner overview. Timeline entries link to the corresponding pull request and show its review or merge state.

## [0.7.3] - 2026-11-17

### Added

- Open the owner console on Grunt's current work and source status. Show successful replies and reported tokens per source for today and this week, with detailed diagnostics in separate views.

## [0.7.2] - 2026-11-17

### Added

- Follow Amazing Adventure from the owner console or Chad terminal. The feed shows Grunt’s visible progress updates, tool outcomes, current provider, last reply and provider errors.

## [0.7.1] - 2026-11-17

### Fixed

- Sync Fly's latest staged app secrets in the deployment runner before deploying, so Google login and collector credentials staged elsewhere are activated with the image.

## [0.7.0] - 2026-11-17

### Added

- Inspect retained request, fallback and safe HTTP/CLI transport traces in a private owner console designed for `/admin/`. Google login allows only explicitly configured verified owner emails; missing configuration fails closed. Diagnostic reads and exports do not send model prompts; production sign-in verification remains pending.
- Keep a bounded private local diagnostics journal with correlated request IDs, observed transport outcomes and reported token usage; missing usage remains unknown. An explicitly enabled outbound owner collector projects sanitized observations, maintenance/scout progress and system metadata without enrolling ordinary installations.
- Allow honestly disclosed ordinary retention, training and review in provider scouting under the operator's standing approval. Unknown zero-retention guarantees no longer block integration; end-user source-specific grouped consent remains required.
- Make Grunt the current project, repository, configuration and interface name, with explicit compatibility for existing installations. Restore public-only GitHub Actions CI on standard Ubuntu runners. See the [compatibility guide](docs/reference.md#compatibility-with-existing-installations).

- Run the operator's twice-daily provider scout with guarded Squire signup, isolated checks and live routing probes, two independent reviews, and resumable PR merge/npm publication. Qualified providers reach new installations only after the published package and its default registry are verified.
- Recover sources automatically: when no source can answer a request, the daemon adds vetted providers in the background (saved Squire access first, then signup) for providers whose data-sharing approval is already recorded. One run at a time; the next request finds the new source.

### Fixed

- Accept safe documentation navigation URLs in scouting evidence and isolate malformed candidate rows, preserving valid findings without admitting rejected rows to promotion.
- Keep the bundled provider registry as the minimum revision, so an older remote registry or cache cannot hide providers included in a newer release.
- Send automatic requests that carry function tools only to sources that return tool calls to the harness. OpenCode runs its own tools and returns final text, so it now receives tool-bearing requests only when the caller names `opencode`. A task bound to OpenCode hands off to a tool-capable source once tools appear. When none is usable, grunt returns a clear error instead of a text-only reply. This restores the filter from #45 that #47 removed while only FreeLLMAPI and Gateway supported tools.

## [0.6.10] - 2026-11-15

### Added

- Add `npx usegrunt update` to fetch the latest official release and replace the installed daemon without repeating setup or sign-in. Preserve service configuration, ports, enabled sources and maintenance state, with rollback if startup fails.

### Fixed

- Reject unknown CLI commands instead of treating them as requests to start a daemon. Pause maintenance during an update while existing routes remain available until the runtime is ready to replace.

### Validation

- All 1,159 tests across 64 files passed, along with lint, TypeScript and build. Independent updater review covered rollback, cancellation, old installations, custom service state and configuration preservation.
- Read-only validation accepted Chad's actual managed service configuration without stopping the daemon or making network requests. macOS service behavior is covered by fixtures; its existing launch agent must be running before update.

## [0.6.9] - 2026-11-15

### Added

- Check free sources through a persistent daily maintenance queue, one at a time with a 60–90-second gap after each check finishes. Reuse recent successful replies, defer busy/setup/cooling-down sources, and show last/next checks in dashboard details and JSON.
- Use bounded exact-source reply probes with normal free-access guards, and read-only metadata checks for idle Clixad to avoid automatic wallet or streak claims. Keep maintenance separate from provisioning and parallel first-time onboarding; routine upkeep no longer starts account signup, CLI installation or browser repair.

### Validation

- All 1,126 tests across 63 files passed, along with lint, TypeScript and build. Independent review covered scheduling, restart persistence, cleanup, foreground priority and concurrent observation ordering. A real read-only Clixad check recorded metadata evidence with zero inference calls.
- A staggered live pass received exact-source HTTP 200 replies from all eleven providers with no failures or duplicate prompts. The actual maintenance queue resumed the saved pass for its last four providers and persisted their outcomes; its ordinary completion-to-start gaps stayed within 60–90 seconds. One longer handoff pause was recorded separately.

## [0.6.8] - 2026-11-15

### Added

- Add `usegrunt status`, `status --watch` and `status --json` for cached source activity, verified replies, approval needs and routing cooldowns. The color terminal view supports narrow panes, keyboard details, disabled sources and plain output.
- Show a passive source dashboard during parallel onboarding after the first verified reply. Yield to foreground confirmations, then open the interactive watch view after setup releases its browser client and ownership lease.
- Remember the successfully installed daemon port so the status command can reopen a custom-port installation. Status reads never invoke providers or expose browser handoff links, credentials, prompts or upstream error payloads.

### Validation

- All 1,082 tests across 61 files passed, along with lint, TypeScript checks and a clean build. Independent review found no remaining blockers.
- A real terminal verified all eleven rows, colors, selection, details, resizing, offline state, quit behavior and screen/input restoration. A live Kilo reply moved from unknown through answering to ready; forty cached status reads added no provider calls.

## [0.6.7] - 2026-11-15

### Changed

- Start the local daemon before provider provisioning and make Grunt usable after the first correctly attributed provider reply. Continue the other signups and queued Squire confirmations in the setup terminal; later provider failures do not turn a working installation into a failure.
- Bootstrap Squire lazily so anonymous Kilo and OpenCode access can become usable while account-based providers connect. Choose coding tools before concurrent signups request input, then apply their configuration after the first verified reply.
- Verify at most three providers concurrently without occupying the six provisioning slots. Admit each provider independently without restarting the daemon.

### Fixed

- Coordinate foreground setup and daemon maintenance with short-lived, private setup ownership. Pending providers are excluded from automatic routing and health discovery, and foreground-owned signups are not duplicated by the daemon.
- Discover a Grunt-owned OpenCode configuration created after daemon startup when launching its private CLI server. Preserve inherited configuration for anonymous access when that file does not exist.
- Keep Squire's bootstrap client configuration in Grunt's private directory, so its installer cannot race coding-tool configuration writes. Cancel owned installation commands when setup ownership is lost, and make settled-provider verification one-shot even when preparation metadata remains present.

### Validation

- All 1,026 tests across 57 files passed, along with lint, TypeScript checks and a clean build.
- An isolated live runtime verified anonymous Kilo and returned a correctly attributed automatic-route reply while Perch remained unfinished. The unfinished provider received no health checks or inference. The test did not install Squire or create provider accounts and is not a blank-machine signup benchmark.
- The installed candidate matched all 70 packaged runtime files. Current warm checks passed for ten sources, including a successful bounded Mistral Vibe recheck after an initial failure. Runcrate returned an upstream rate-limit response with a reset delay; its exact quota bucket was not established. No provider account or funding changes were made.

## [0.6.6] - 2026-11-15

### Added

- Connect BeatAPI's `deepseek-v4.1-flash-free` through Squire with a key restricted to free models. Its continuous free route permits one successful request per minute and leaves the separate one-time $2 welcome credit untouched. No numeric daily or token-per-minute allowance is promised.
- Connect Pollinations' `community/morriszdweck/glm-5.3-flash-free` through Squire with a hard zero-budget, Quest-only key and minimal usage permissions. A positive unused Quest balance is required; the one-time first-key reward supplies it and the zero-priced route does not spend it. Grunt pins that single community route, verifies its free-access metadata and model identity, and bridges function calls through validated JSON. Availability is best effort, with no promised daily quota or reset schedule.
- Add Clixad's native free `glm-5.3-flash` route through privately installed CLI `0.0.1-beta.51` and ordinary GitHub device pairing. Require a zero wallet before and after user inference and native free/zero-charge metadata. Idle checks never run the wallet or streak claim. There is no atomic protection against an external deposit during inference, no hard upstream output cap, and no independent physical-model attestation from the native SSE.
- Add Perch's official Starter DeepSeek route through pinned CLI `2.4.132`, with 20,000 Perch Tokens per month and no surprise overages. Require active Starter, optional Data Program off, and both Use memory and Learn new memories off through official settings, without deleting notes. Keep native identity and memory settings verified, use private request context, deny native actions and clean up owned PTYs. Local output limits do not hard-cap upstream generation; the official model aliases are not independent physical-model attestation.

### Changed

- Set the automatic pool to eleven sources. OpenCode, Kilo and Zro share the stable 80% in proportions 6:8:5; eight experimental sources have weight 2.5% each.
- Run up to six setup jobs and three provider browser operations concurrently, sharing one Squire connection and cached metadata. Reuse Google/GitHub identities, ask once for nine active sharing policies and group provider-specific human exceptions; each provider can still require its own security verification. Declining sharing still permits eligible Zro and LiveKit setup.
- When Squire explicitly offers goal completion after navigation uncertainty, allow a grouped, default-No human attestation of the full requested goal before resuming the same session. Generic captcha confirmation, background setup and provider refusals cannot take this path.
- Reuse valid saved connections during restart. Background verification preserves BeatAPI, Pollinations and Perch receipts on transient failure, never falls into interactive setup, and stops before creating repeated Squire handoff links.
- Switch the default Kilo source from Auto Free to `particle-ai/particle-1:free`, a distinct model post-trained from DeepSeek V4.1 Flash with a listed one-million-token context and native function calls. The anonymous route needs no account or API key and allows 200 requests per hour per IP, subject to upstream capacity, without one-time credits. Standard DeepSeek catalog routes remain paid. Kilo's changed Particle-specific training disclosure requires fresh grouped approval.
- Retire Grunt-owned legacy Kilo Auto and Nemotron rows. With current Particle consent, the legacy guard can register Particle against an existing owned key, preserving disabled Particle rows and their priorities and all user custom keys, rows and priorities. Runtime migration creates no account, key or router service. Metadata-only migration was verified on the existing Chad backend.

### Removed

- Disable Freebuff in all grunt routing, filter it from saved source/environment selections, disable owned legacy fallbacks and stop starting the port-8789 bridge. Preserve the person's native application and account. The failed DeepSeek-pin prototype is not shipped.
- Retire APInex after its recurring 25-million-unit daily entitlement changed to require a $5 top-up. No purchase is made, and a one-time Telegram reward is excluded. Historical sharing records for either retired provider cannot re-enable routing.

### Validation

- BeatAPI and Pollinations passed real Grunt prompt, function-tool, correlated-result and large-context proofs without charges: 210,090 and 210,223 input tokens respectively. Kilo Particle passed the same four proofs at 210,165 input tokens with reported cost zero and no account or key; the reviewed candidate is installed on Chad at port 8792.
- Clixad's production source passed all four proofs at 210,321 input tokens, with native free/zero-charge metadata and zero wallet balance before and after. Perch's production source passed all four at 226,316 input tokens and 101 output tokens; 153 focused source/helper tests and independent review passed. After the Perch probes, Starter showed 19,726 of 20,000 PT remaining, with the Data Program and both memory switches off.
- The packaged Clixad setup helper installed the pinned private CLI, reused native authentication, passed the background probe and returned a production hello with 252 input and 63 output tokens. A separate blank-machine onboarding run is not claimed.
- Perch's initial native Google pairing required operator assistance. After verified Starter eligibility, matching identity and memory-off checks, the production helper reused that login, passed its background check and returned a Grunt hello with 16,245 input and 38 output tokens. Conflicting quota views are recorded conservatively; no larger recurring allowance is promised.
- All 954 tests across 51 files passed, along with lint, TypeScript checks and a clean build. Independent final integration review passed, including retired-only upgrades, the manual-attestation boundary and noninteractive restart coverage. Checks used the previous local-only CI policy.
- The final installed package returned real, correctly attributed replies through all eleven providers on Chad at port 8792. Freebuff and APInex requests were rejected. A second restart kept all eleven available, preserved receipt bytes and modification times, and opened no verification handoffs. The gateway's eleven-source registry, ETag behavior and health checks were verified.

## [0.6.5] - 2026-11-15

### Added

- Add LiveKit's DeepSeek V4.1 Flash route to automatic setup and `usegrunt add livekit`. Squire connects the free Build account and one free project, then completes the official CLI's browser pairing.
- Install LiveKit CLI 2.19.4 privately on Linux and macOS, for x64 and arm64, using pinned release checksums. Its credentials stay in the official private CLI configuration; grunt holds only ten-minute inference tokens in memory.
- Restrict LiveKit to the free Build plan's documented $2.50 monthly included inference allowance, which resets at the start of the calendar month and has a hard stop. No card, paid fallback, room or agent hosting is needed. The observed dashboard showed Build, a $0 next invoice and no payment method; it did not expose the remaining inference balance.

### Changed

- Expand the automatic pool from eight to nine sources. Keep stable weights at 80%; Token Harbor, Runcrate, APInex, Mistral Vibe Free and LiveKit now receive 4% each.
- Keep the existing seven grouped data-sharing policies. LiveKit documents [zero retention and no training for inference](https://docs.livekit.io/agents/models/inference/) and adds no sharing approval. Declining the grouped policies still permits eligible Zro and LiveKit setup.

### Validation

- The production LiveKit adapter passed four Grunt proofs: a short prompt, a function-tool call, its correlated result follow-up and a context with 210,077 input tokens. Independent code review and local regression checks passed; a separate blank-machine onboarding run is not claimed.

## [0.6.4] - 2026-11-15

### Added

- Offer Runcrate's free DeepSeek V4.1 Flash route through Squire, subject to a GitHub account at least 30 days old, no paid balance or payment method, and automatic top-ups disabled. Its recurring weekly allowance is not quantified.
- Offer APInex's `free/deepseek-v4.1-flash` route with a personal Gmail Google login, daily check-in and a strict free route that never spends wallet funds. Its observed daily allowance is 25 million weighted units, approximately 8.33 million DeepSeek tokens at weight 3.
- Offer GLM 5.3 Flash through Mistral's native Vibe Free CLI, using its $10 monthly Vibe Code allowance with pay-as-you-go disabled and no payment method. Ordinary Mistral API credit is not used.

### Changed

- Expand the bundled automatic pool from five to eight sources. Keep the stable tier at 80%; Token Harbor, Runcrate, APInex and Mistral Vibe Free share the experimental 20% equally.
- Extend the existing grouped data-sharing approval to the three new sources. Setup still runs up to three service jobs concurrently and preserves previously connected routes.
- Keep Cloudflare Qwen outside the pool by the owner's choice. This release used manual npm and gateway registry publication under the former CI policy. It updated two existing gateway file overlays; a later full image deployment must remove those overlays.

### Validation

- Each new production adapter passed a short prompt, a function-tool call and its result follow-up. All three models also passed contexts larger than 200,000 tokens through Grunt. Signup and recovery paths have local regression coverage; a separate blank-machine onboarding run is not claimed.

## [0.6.3] - 2026-11-14

### Added

- Connect Zro's daily free DeepSeek V4.1 Flash through automatic Squire signup, with a check that the account has no paid plan, purchased balance or payment method.
- Add Token Harbor's weekly free DeepSeek V4.1 Flash route after explicit data-sharing approval.
- Approve Freebuff, OpenCode, Kilo and Token Harbor data-sharing policies together during setup, remember the approved policies and skip providers whose current policy has not been approved.
- Add an optional direct NVIDIA integration, excluded from the default pool while account verification remains unvetted.

### Changed

- Expand the bundled pool to Freebuff, OpenCode, Kilo and Zro, with opt-in Token Harbor. Provider setup continues concurrently and verifies each service separately.
- Rotate new OpenCode conversations across its three free models, keep follow-ups on their selected model and try another free model when quota runs out.

### Fixed

- Preserve previously connected API sources when setup is repeated.
