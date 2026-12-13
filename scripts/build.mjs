import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
// The write-only PostHog project key for release builds (docs/router.md#4-usage-telemetry).
const posthogKey = process.env.POSTHOG_PROJECT_KEY?.trim() ?? '';
if (posthogKey && !/^phc_[A-Za-z0-9_-]+$/.test(posthogKey)) throw new Error('POSTHOG_PROJECT_KEY must be a PostHog project key (phc_...)');
async function bundleDaemon(outfile) {
  await build({
    entryPoints: [fileURLToPath(new URL('../src/local/main.ts', import.meta.url))],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: ['@trusty-squire/mcp', 'esbuild'],
    alias: {
      '@libsql/client': fileURLToPath(new URL('../src/local/bundled-sqlite.ts', import.meta.url)),
      'jsonc-parser': fileURLToPath(import.meta.resolve('jsonc-parser/lib/esm/main.js')),
    },
    define: {
      GRUNT_MODEL_FAMILIES: await readFile('registry/models.json', 'utf8'),
      GRUNT_MCP_TOOL_PROXIES: await readFile('registry/mcp-tool-proxies.json', 'utf8'),
      GRUNT_OPENAI_ROUTES: await readFile('registry/openai-routes.json', 'utf8'),
      GRUNT_DAEMON_BUNDLE: 'true',
      GRUNT_BUNDLED_VERSION: JSON.stringify(version),
      GRUNT_POSTHOG_KEY: JSON.stringify(posthogKey)
    },
    banner: { js: "import { createRequire as gruntCreateRequire } from 'node:module'; const require = gruntCreateRequire(import.meta.url);" },
  });
}

if (process.argv[2] === '--daemon-only') {
  const outfile = process.argv[3];
  if (!outfile) throw new Error('Usage: node scripts/build.mjs --daemon-only <outfile>');
  await bundleDaemon(outfile);
  process.exit(0);
}

await rm('dist', { recursive: true, force: true });
execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('typescript/bin/tsc'))], { stdio: 'inherit' });
await copyFile('src/local/grunt-session.js', 'dist/local/grunt-session.js');
// The CLI (usegrunt setup) runs the tsc output, so it gets the key as a module.
if (posthogKey) await writeFile('dist/local/telemetry-key.js', `export const POSTHOG_KEY = ${JSON.stringify(posthogKey)};\n`);
await bundleDaemon('dist/local/daemon.mjs');
const { bundlePiAudit, PI_AUDIT_MODULE_FILE } = await import('../dist/local/pi-audit-bundle.js');
await writeFile(`dist/local/${PI_AUDIT_MODULE_FILE}`, await bundlePiAudit());
const { bundlePiContext, PI_CONTEXT_MODULE_FILE } = await import('../dist/local/pi-context-bundle.js');
await writeFile(`dist/local/${PI_CONTEXT_MODULE_FILE}`, await bundlePiContext());
const { bundlePiReceipts, PI_RECEIPTS_MODULE_FILE } = await import('../dist/local/pi-receipts-bundle.js');
await writeFile(`dist/local/${PI_RECEIPTS_MODULE_FILE}`, await bundlePiReceipts());
const { bundlePiTools, copyPiGrammars, PI_TOOLS_MODULE_FILE, PI_GRAMMARS_DIR } = await import('../dist/local/pi-tools-bundle.js');
await writeFile(`dist/local/${PI_TOOLS_MODULE_FILE}`, await bundlePiTools());
await copyPiGrammars(`dist/local/${PI_GRAMMARS_DIR}`);

await mkdir('dist/registry', { recursive: true });
await copyFile('registry/models.json', 'dist/registry/models.json');
await copyFile('registry/mcp-tool-proxies.json', 'dist/registry/mcp-tool-proxies.json');
await copyFile('registry/openai-routes.json', 'dist/registry/openai-routes.json');
// The packaged registry leaves out offers whose end date has passed (src/registry.ts publishedRegistry).
const { bundledRegistry, publishedRegistry, validateRegistry } = await import('../dist/registry.js');
await writeFile('dist/registry/adapters.json', `${JSON.stringify(validateRegistry(publishedRegistry(bundledRegistry)), null, 2)}\n`);

await mkdir('dist/skills/grunt-status', { recursive: true });
await copyFile('skills/grunt-status/SKILL.md', 'dist/skills/grunt-status/SKILL.md');
