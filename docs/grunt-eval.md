# Grunt coding eval

Run the eval on the Linux host with Pi and the managed Grunt extensions installed and Grunt listening on `127.0.0.1:8788`. Use Node 22.18 or newer. Point `GRUNT_EVAL_APM_REPO` at a Git source that can serve the pinned APM commit. A local bare mirror works for unattended runs.

```sh
GRUNT_EVAL_APM_REPO=/path/to/apm.git OPENBW_MPQ_DIR=/path/to/sc-mpq npm run eval
```

The run uses four fixed tasks and their pinned commits. APM's two checks run the page module and real UI controller against a simulated engine and network. They need no Blizzard assets. `OPENBW_MPQ_DIR` points Pi's tools at the host's assets if it runs APM's own tests. `npm run eval -- --check-fixtures` checks that every frozen baseline fails its hidden assertion without sending inference requests.

The runner starts a managed Pi session and a vanilla `--no-extensions` session together for each task. Both have up to 15 minutes from the same start. Each works in its own temporary checkout. Pi stays open between prompts and reopens the same session ID if the process exits. Managed Pi uses the installed Grunt extensions plus the installed compaction and retry settings. Its audit can read the installed Grunt configuration. Both use the installed `grunt/grunt` model configuration on the same daemon. The runner grades the checkout after each turn and stops an arm once its acceptance check passes.

The table goes to standard output and a Markdown file. The accompanying JSON gives individual task scores, provider and model counts, diagnostic coverage, and request composition byte counts. Files default to `${XDG_STATE_HOME:-~/.local/state}/grunt-eval` and can be redirected with `GRUNT_EVAL_RESULTS_DIR`. Use `GRUNT_EVAL_PI` to select the Pi executable, `GRUNT_EVAL_PI_PROFILE` to select the managed profile, or `GRUNT_EVAL_GRUNT_REPO` to use a local Grunt mirror.

- **Tasks passed** counts passing hidden checks across the four tasks.
- **Reported tokens/pass** divides reported input and output tokens from tagged daemon attempts by tasks passed. Audit calls to other endpoints are outside this counter. Daemon input tokens already include any cache reads. A `≥` indicates incomplete usage. A dash indicates that no ratio was available.
- **Metered attempts** shows attempts with both input and output counts. **Request composition** shows requests with byte counts.
- **Provider/model turns** counts successful client requests by the serving attempt for each task and arm. Grunt's reported model labels are used as-is. Counts represent routing exposure when several models contribute to one task. Missing model labels appear as unreported.
- **Wall min** adds the time each arm used across the task windows. **Stuck min** counts complete one-minute intervals with no Pi tool completion, including time spent waiting for a provider.

For a Grunt behavior change, run the same suite before and after activating the change and put both tables in the pull request. Evaluate one behavior change at a time. Crash fixes are exempt.

## Nightly schedule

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
ExecStart=/absolute/path/to/node scripts/eval/run.mjs
TimeoutStartSec=75min
```

Install the service and [timer](../scripts/eval/grunt-eval.timer) under `~/.config/systemd/user/`, then run `systemctl --user daemon-reload` and `systemctl --user enable --now grunt-eval.timer`. The timer runs at 03:00 local time. The journal records the same table written to the results directory. Read it with `journalctl --user -u grunt-eval.service`.
