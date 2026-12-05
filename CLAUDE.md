# Grunt

One TypeScript Node CLI and local inference router. Read README.md and docs/reference.md for setup and behavior.

- `src/local/main.ts`: CLI and local daemon entry point (`usegrunt`, `grunt-local`).
- `registry/adapters.json` is the canonical registry that current daemons fetch from GitHub. GitHub Pages supplies the compatibility feeds at `grunt.run`. The v4 feed uses `--publish` for 0.10.28, v3 uses `--publish-v3` for 0.10.26 and 0.10.27, and v2 uses `--publish-v2` for 0.10.24 and 0.10.25. The v1 feed uses `--publish-v1` for older daemons.

Route health belongs to the runtime. Never open a thread for one flaky, slow, quota-limited or size-limited provider. Open one only when a class of failures escapes cooldown, demotion, learned input limits or eviction. Fix the general detector or routing policy. Provider-specific patches and hardcoded workarounds are out of scope.

Follow AGENTS.md for how grunt may phrase requests to providers.

Run `pnpm lint`, `pnpm test`, and `pnpm build`. Use Node 22 or later.

The operator-only provider scout, live upgrade, activity feed and Amazing Adventure maintenance tools
live in a separate private operator repository, not in this repo.
The [harness fixture notes](src/local/fixtures/README.md) describe recorded inputs.

CI runs in GitHub Actions only while this repository is public. Use the standard
Ubuntu GitHub-hosted runner; never enable larger paid runners or artifact/cache
uploads for this workflow. Keep the public-visibility job guard. Once the repository
is public, require the exact-head `test` check from `.github/workflows/ci.yml`
before merging. Run local checks while preparing the visibility transition.
Publication workflows have separate enablement and credentials.

The local daemon (`grunt-local`) and its loopback `/v1/*` harness routes run on
the user's machine. Anonymous usage counts go directly to US PostHog
(`docs/router.md#4-usage-telemetry`); there is no Grunt gateway server or custom
admin console in this repository. Never expose the inference daemon publicly,
log raw provider errors, or persist prompts, responses, OAuth codes or
credentials.
