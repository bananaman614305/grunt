import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { disabledAdapters } from "./registry.js";
import { REGISTRY_URL } from "./local/registry.js";

const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const cname = readFileSync(new URL("../site/CNAME", import.meta.url), "utf8");
const siteWorkflow = readFileSync(new URL("../.github/workflows/site.yml", import.meta.url), "utf8");
const registry = JSON.parse(readFileSync(new URL("../site/registry.json", import.meta.url), "utf8")) as {
  adapters: { id: string }[];
  retired?: string[];
};
// Steps of the site workflow's single job: each one's full text, name and run script.
const workflowSteps = siteWorkflow.split(/^      - /m).slice(1).map((body) => {
  const name = body.startsWith("name: ") ? body.slice("name: ".length, body.indexOf("\n")) : "";
  const block = body.match(/^ {8}run: \|\n((?: {10}.*\n?)+)/m)?.[1];
  const run = block ? block.replace(/^ {10}/gm, "").trim() : (body.match(/^(?: {8})?run: (.+)$/m)?.[1] ?? "").trim();
  return { name, body, run };
});
const workflowTriggers = { push: JSON.parse(siteWorkflow.match(/^    paths: (\[.*\])$/m)?.[1] ?? "[]") as string[] };
const stagedChecks = () => [...(workflowSteps.find((step) => step.name === "Check staged site")?.run ?? "").matchAll(/^test -f (\S+)$/gm)].map((match) => match[1]);
const enabled = registry.adapters.map((a) => a.id).filter((id) => !disabledAdapters.has(id));
const idOf = (name: string) => name.toLowerCase().replace(/\s+/g, "");
const texts = (pattern: RegExp) => [...html.matchAll(pattern)].map((m) => m[1].trim());

describe("grunt.run landing page", () => {
  it("leads with the too-free-to-meter hero", () => {
    const h1 = html.match(/<h1>([\s\S]*?)<\/h1>/)?.[1] ?? "";
    expect(h1).toContain('<span class="sr">Intelligence too free to meter.</span>');
  });

  it("ends with only the CTA line, the setup command and the miner", () => {
    const end = html.match(/<section class="cta-end">([\s\S]*?)<\/section>/)?.[1] ?? "";
    expect(end.replace(/<svg[\s\S]*?<\/svg>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
      .toBe("Put grunt to work on your hardest problems, free of charge. $ npx usegrunt setup COPY");
    expect(end).toContain('data-cmd="npx usegrunt setup"');
    expect(html.indexOf("</section>", html.indexOf('class="cta-end"'))).toBeLessThan(html.indexOf("<footer>"));
  });

  it("checks source names and count in the landing-page illustration", () => {
    const named = [
      ...texts(/<div class="tag">([^<]+)<\/div>/g).filter((t) => t !== "YOUR AGENT"),
      ...texts(/<div class="hd"><b>([^<]+)<\/b>/g),
      ...texts(/<div class="src">[\s\S]*?<span>([^<]+)<\/span>/g),
    ];
    const more = named.filter((n) => /^\+ \d+ more$/.test(n));
    const names = named.filter((n) => !more.includes(n)).map(idOf);
    // The existing Kilo illustration and count remain until the landing-page copy is revised separately.
    const showsRetiredKilo = names.includes("kilo") && registry.retired?.includes("kilo");
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      if (showsRetiredKilo && name === "kilo") continue;
      expect(enabled, name).toContain(name);
    }
    const listed = new Set(texts(/<div class="src">[\s\S]*?<span>([^<]+)<\/span>/g).filter((n) => !more.includes(n)).map(idOf));
    expect(more).toEqual([showsRetiredKilo ? "+ 8 more" : `+ ${enabled.length - listed.size} more`]);
    for (const id of disabledAdapters) expect(html.toLowerCase()).not.toContain(id);
    for (const gone of ["dots", "codex"]) expect(html.toLowerCase()).not.toMatch(new RegExp(`\\b${gone}\\b`));
  });

  it("publishes the static site and registries to Cloudflare Pages after staging and validation", () => {
    expect(existsSync(new URL("../site/registry.json", import.meta.url))).toBe(true);
    expect(existsSync(new URL("../site/v2/registry.json", import.meta.url))).toBe(true);
    expect(existsSync(new URL("../site/v3/registry.json", import.meta.url))).toBe(true);
    expect(existsSync(new URL("../site/v4/registry.json", import.meta.url))).toBe(true);
    expect(cname.trim()).toBe("grunt.run");
    expect(existsSync(new URL("../site/_redirects", import.meta.url))).toBe(false);
    expect(existsSync(new URL("../site/_headers", import.meta.url))).toBe(false);

    // Structural workflow invariants rather than a copy of each shell line.
    // A change to any registry input or to the code that validates and publishes it redeploys the feed.
    const registryInputs = readdirSync(new URL("../registry/", import.meta.url)).filter((file) => file.endsWith(".json")).map((file) => `registry/${file}`);
    expect(registryInputs).toContain("registry/adapters.json");
    expect(workflowTriggers.push).toEqual(expect.arrayContaining([
      "site/**", ...registryInputs, "src/registry.ts", "src/registry-publish.ts", "src/quota-policy-schema.ts", "scripts/registry-pages.mjs", ".github/workflows/site.yml",
    ]));
    expect(siteWorkflow).toMatch(/^  push:\n    branches: \[main\]$/m);
    expect(siteWorkflow).toMatch(/^  workflow_dispatch:$/m);
    expect(siteWorkflow).toMatch(/^permissions:\n  contents: read\n(?! )/m);

    const names = workflowSteps.map((step) => step.name);
    const stepWith = (pattern: RegExp) => workflowSteps.findIndex((step) => pattern.test(step.run));
    const freeze = stepWith(/scripts\/registry-pages\.mjs freeze dist\/site/);
    const publish = stepWith(/src\/registry-publish\.ts registry\/adapters\.json --publish-v\d+ dist\/site\//);
    // The publish step writes the feed clients read now, never over a frozen earlier feed.
    const currentFeed = new URL(REGISTRY_URL).pathname.slice(1);
    const currentVersion = currentFeed.match(/^v(\d+)\/registry\.json$/)?.[1];
    expect(currentVersion).toBeDefined();
    const published = [...siteWorkflow.matchAll(/src\/registry-publish\.ts registry\/adapters\.json --publish-v(\d+) (\S+)/g)].map((match) => ({ version: match[1], output: match[2] }));
    expect(published).toEqual([{ version: currentVersion, output: `dist/site/${currentFeed}` }]);
    const check = names.indexOf("Check staged site");
    const deploy = names.indexOf("Deploy to Cloudflare Pages");
    expect(freeze).toBeGreaterThan(-1);
    expect(publish).toBeGreaterThanOrEqual(freeze);
    // Within the staging step, the frozen registries exist before the current version is published.
    expect(workflowSteps[publish]!.run.indexOf("--publish-v")).toBeGreaterThan(workflowSteps[freeze]!.run.indexOf("freeze"));
    expect(check).toBeGreaterThan(publish);
    expect(deploy).toBe(workflowSteps.length - 1);
    expect(deploy).toBeGreaterThan(check);

    // Every site file the staging step copies exists, and the check step verifies the staged entry points.
    const copied = [...workflowSteps[freeze]!.run.matchAll(/(?<![\w/])site\/[\w.-]+/g)].map((match) => match[0]);
    expect(copied).toEqual(expect.arrayContaining(["site/index.html", "site/CNAME", "site/favicon.svg"]));
    for (const file of copied) expect(existsSync(new URL(`../${file}`, import.meta.url)), file).toBe(true);
    expect(stagedChecks()).toEqual(expect.arrayContaining(["dist/site/index.html", "dist/site/.nojekyll", "dist/site/registry.json", "dist/site/v1/registry"]));

    const deployStep = workflowSteps[deploy]!;
    expect(deployStep.body).toContain("if: github.ref == 'refs/heads/main'");
    expect(deployStep.body).toContain("CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}");
    expect(deployStep.body).toContain("CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}");
    expect(deployStep.run).toMatch(/^npx --yes wrangler@\d+\.\d+\.\d+ pages deploy dist\/site --project-name grunt-run --branch main$/);

    for (const forbidden of ["pages: write", "id-token: write", "github-pages", "actions/configure-pages@", "actions/upload-pages-artifact@", "actions/deploy-pages@"]) {
      expect(siteWorkflow).not.toContain(forbidden);
    }
  });

  it("publishes concise harness setup instructions at /harnesses for Pi, Claude Code, Codex, OpenCode, and generic clients", () => {
    const harnessesPath = new URL("../site/harnesses.html", import.meta.url);
    expect(existsSync(harnessesPath)).toBe(true);
    const harnessesHtml = readFileSync(harnessesPath, "utf8");

    expect(html).toContain('href="/harnesses"');
    // The site workflow stages and checks both /harnesses.html and /harnesses/.
    expect(stagedChecks()).toEqual(expect.arrayContaining(["dist/site/harnesses.html", "dist/site/harnesses/index.html"]));

    expect(harnessesHtml).toContain("https://grunt.run/harnesses");
    expect(harnessesHtml).toContain("http://127.0.0.1:8788/v1");
    expect(harnessesHtml).toContain("http://127.0.0.1:8788");
    expect(harnessesHtml).toContain("pi --provider grunt --model grunt");
    expect(harnessesHtml).toContain("claude --settings ~/.claude/grunt.settings.json --model grunt");
    expect(harnessesHtml).toContain("usegrunt codex");
    expect(harnessesHtml).toContain("OPENCODE_CONFIG=~/.config/opencode/grunt.opencode.json opencode");
    expect(harnessesHtml).toContain("OPENAI_BASE_URL");
    expect(harnessesHtml).toContain("ANTHROPIC_BASE_URL");
    expect(harnessesHtml).toContain("usegrunt status");
    expect(harnessesHtml).toContain("usegrunt ui");
  });
});
