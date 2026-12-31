import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { vetArchive } from "./local/update.js";
import { PI_BUNDLES } from "./local/pi-bundles.js";

it("tracks only the local app, packaged skill, proof adapters, static site, registry, configuration and release workflows", () => {
  const paths = execFileSync("git", ["ls-files"], { encoding: "utf8" }).trim().split("\n");
  const files = new Set([".gitattributes", ".gitignore", "AGENTS.md", "CLAUDE.md", "README.md", "VISION.md", "CHANGELOG.md", "package.json", "pnpm-lock.yaml", "tsconfig.json", "eslint.config.js", "vitest.config.ts", "docs/reference.md", "docs/efficiency.md", "docs/router.md", "docs/antseed-vikey-provisioning.md", "docs/providers/freepi.md", "PRODUCT.md", "DESIGN.md", "registry/adapters.json", "proof/free-api-route.mjs", "proof/nvidia-route.mjs", "proof/opencode-model-pool.mjs", "proof/model-gate.mjs"]);
  files.add("docs/deepseek-coverage.md");
  files.add("scripts/deepseek_coverage.py");
  files.add("scripts/deepseek_user_days.py");
  files.add("scripts/retain_deepseek_days.py");
  files.add("scripts/test_deepseek_coverage.py");
  files.add("scripts/test_deepseek_user_days.py");
  files.add("scripts/test_retain_deepseek_days.py");
  files.add("docs/providers/adapter-migration.md");
  files.add("docs/providers/standard-openai-compatible.md");
  files.add("registry/models.json");
  files.add("registry/mcp-tool-proxies.json");
  files.add("registry/openai-routes.json");
  files.add("registry/v5-apps.json");
  files.add("proof/opencode-acceptance.mjs");
  files.add("proof/opencode-acceptance-request.json");
  files.add("proof/opencode-receipts.mjs");
  files.add("proof/opencode-wire.mjs");
  files.add("scripts/build.mjs");
  files.add("scripts/build-signals.mjs");
  files.add("scripts/fleet-report.mjs");
  files.add("scripts/posthog-query.mjs");
  files.add("scripts/registry-drift-check.mjs");
  files.add("scripts/registry-pages.mjs");
  files.add("scripts/smoke-daemon.mjs");
  files.add("scripts/smoke-packed-cli.mjs");
  files.add("scripts/recovery-audit.mjs");
  files.add("scripts/qualify-tool-route.mjs");
  files.add("scripts/matched-provider-benchmark.mjs");
  files.add("docs/matched-provider-benchmark.md");
  files.add("scripts/sync-model-benchmarks.mjs");
  files.add("scripts/verification-benchmark.ts");
  files.add("scripts/production-routing-benchmark.ts");
  files.add("scripts/run-production-routing-benchmark.mjs");
  files.add("docs/provider-resilience.md");
  files.add("scripts/preferred-outage-benchmark.ts");
  files.add("scripts/shared-outage-benchmark.ts");
  files.add("scripts/shadow-routing-benchmark.ts");
  files.add("scripts/supply-ablation-benchmark.ts");
  files.add("scripts/verified-work.ts");
  files.add("scripts/coding-fixture.ts");
  files.add("scripts/provider_metrics.py");
  files.add("scripts/test_provider_metrics.py");
  files.add("skills/grunt-status/SKILL.md");
  for (const path of ["docs/efficiency-round3-results.md", "docs/efficiency-empirical-results.md", "docs/passive-efficiency.md", "scripts/metadata-benchmark.ts", "scripts/routing-replay-benchmark.ts", "scripts/passive-efficiency-collector.py", "scripts/test_passive_efficiency_collector.py"]) files.add(path);
  expect(paths.length).toBeGreaterThan(15);
  for (const path of paths) expect(files.has(path) || path.startsWith("workers/fleet-signals/") || path.startsWith("src/") || path.startsWith("site/") || /^registry\/scouting\/\d{4}-\d{2}-\d{2}\.json$/.test(path) || [".github/workflows/ci.yml", ".github/workflows/npm-stats.yml", ".github/workflows/publish.yml", ".github/workflows/site.yml", ".github/workflows/registry-drift.yml", ".github/workflows/signals.yml", ".github/workflows/fleet-signals.yml"].includes(path), path).toBe(true);
  expect(paths.some((path) => path === "src/server.ts" || path.startsWith("src/admin/") || path.startsWith("site/admin/"))).toBe(false);
  expect(paths).toContain("src/local/main.ts");
  expect(paths).toContain("registry/adapters.json");
  expect(paths).toContain("registry/v5-apps.json");
  expect(paths).toContain("site/registry.json");
  expect(paths).toContain("skills/grunt-status/SKILL.md");
});

it("packages usegrunt with the primary command and compatibility aliases", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  expect(pkg.name).toBe("usegrunt");
  expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(pkg.description).toBe("One-command setup for grunt");
  expect(pkg.bin).toEqual({ usegrunt: "dist/local/main.js", "grunt-local": "dist/local/main.js" });
  expect(pkg.files).toEqual(["dist", "README.md"]);
  expect(pkg.pi).toEqual({ skills: ["./dist/skills"] });
});

it("packs a release archive accepted by vetArchive with the skill inside dist/", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { name: string; version: string };
  // Build and pack from a private staging directory so parallel tests never race on the shared repo dist/.
  const stage = mkdtempSync(join(tmpdir(), "grunt-pack-stage-"));
  const destination = mkdtempSync(join(tmpdir(), "grunt-pack-test-"));
  try {
    for (const file of ["package.json", "README.md"]) copyFileSync(file, join(stage, file));
    // The build imports its own output, which resolves dependencies and registry data beside dist/.
    for (const entry of ["node_modules", "registry"]) symlinkSync(resolve(entry), join(stage, entry));
    execFileSync(process.execPath, ["scripts/build.mjs", "--out-dir", join(stage, "dist")], { stdio: "pipe" });
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npm, ["pack", "--ignore-scripts", "--pack-destination", destination], { cwd: stage, stdio: "pipe" });
    const archive = join(destination, `${pkg.name}-${pkg.version}.tgz`);
    const names = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
    const verbose = execFileSync("tar", ["-tvzf", archive], { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 });
    expect(() => vetArchive(names, verbose)).not.toThrow();

    const paths = names.trimEnd().split("\n");
    for (const bundle of Object.values(PI_BUNDLES)) expect(paths).toContain(`package/dist/local/${bundle.file}`);
    expect(paths).toContain("package/dist/skills/grunt-status/SKILL.md");
    expect(paths.some((path) => path.startsWith("package/skills/"))).toBe(false);
    expect(execFileSync("tar", ["-xOf", archive, "package/dist/skills/grunt-status/SKILL.md"], { encoding: "utf8" }))
      .toBe(readFileSync("skills/grunt-status/SKILL.md", "utf8"));
    const registry = JSON.parse(execFileSync("tar", ["-xOf", archive, "package/dist/registry/adapters.json"], { encoding: "utf8" })) as { adapters: { id: string }[] };
    expect(registry.adapters.map(adapter => adapter.id)).toEqual(expect.arrayContaining(["opencode", "perch", "mistral-vibe"]));

    expect(() => vetArchive(
      `${names}package/skills/grunt-status/SKILL.md\n`,
      `${verbose}-rw-r--r-- 0/0 100 2026-11-28 00:00 package/skills/grunt-status/SKILL.md\n`,
    )).toThrow("unsafe path or link");
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(destination, { recursive: true, force: true });
  }
}, 60000);
