import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
// The write-only PostHog project key for release builds (docs/router.md#4-usage-telemetry).
const posthogKey = process.env.POSTHOG_PROJECT_KEY?.trim() ?? '';
if (posthogKey && !/^phc_[A-Za-z0-9_-]+$/.test(posthogKey)) throw new Error('POSTHOG_PROJECT_KEY must be a PostHog project key (phc_...)');
async function bundleOpenCodeRuntimePlugin() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { default } from './opencode-runtime-plugin.js';",
      resolveDir: fileURLToPath(new URL('../src/local', import.meta.url)),
    },
    bundle: true,
    write: false,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
  });
  return outputFiles[0].text;
}

async function bundleDaemon(outfile, openCodePluginSource) {
  const pluginSource = openCodePluginSource ?? await bundleOpenCodeRuntimePlugin();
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
      GRUNT_POSTHOG_KEY: JSON.stringify(posthogKey),
      GRUNT_OPENCODE_RUNTIME_PLUGIN: JSON.stringify(pluginSource)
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

const customOutDir = process.argv[2] === '--out-dir' ? process.argv[3] : undefined;
if (process.argv[2] !== undefined && (process.argv[2] !== '--out-dir' || !customOutDir)) {
  throw new Error('Usage: node scripts/build.mjs [--out-dir <dir> | --daemon-only <outfile>]');
}
const outDir = customOutDir ?? 'dist';
const distImport = rel => import(pathToFileURL(resolve(outDir, rel)).href);

if (customOutDir === undefined) {
  await rm('dist', { recursive: true, force: true });
} else {
  // Custom output directories must be freshly created; never delete caller-supplied paths.
  await mkdir(customOutDir);
}
execFileSync(process.execPath, [
  fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
  ...(outDir === 'dist' ? [] : ['--outDir', outDir])
], { stdio: 'inherit' });
await copyFile('src/local/grunt-session.js', join(outDir, 'local/grunt-session.js'));
const openCodePluginSource = await bundleOpenCodeRuntimePlugin();
await writeFile(join(outDir, 'local/opencode-runtime-plugin.mjs'), openCodePluginSource);
// The CLI (usegrunt setup) runs the tsc output, so it gets the key as a module.
if (posthogKey) await writeFile(join(outDir, 'local/telemetry-key.js'), `export const POSTHOG_KEY = ${JSON.stringify(posthogKey)};\n`);
await bundleDaemon(join(outDir, 'local/daemon.mjs'), openCodePluginSource);
const { PI_BUNDLES, bundlePiModule, copyPiGrammars, PI_GRAMMARS_DIR } = await distImport('local/pi-bundles.js');
for (const bundle of Object.values(PI_BUNDLES)) {
  await writeFile(join(outDir, 'local', bundle.file), await bundlePiModule(Object.keys(PI_BUNDLES).find(name => PI_BUNDLES[name].file === bundle.file)));
}
await copyPiGrammars(join(outDir, 'local', PI_GRAMMARS_DIR));

await mkdir(join(outDir, 'registry'), { recursive: true });
await copyFile('registry/models.json', join(outDir, 'registry/models.json'));
await copyFile('registry/mcp-tool-proxies.json', join(outDir, 'registry/mcp-tool-proxies.json'));
await copyFile('registry/openai-routes.json', join(outDir, 'registry/openai-routes.json'));
// The packaged registry leaves out offers whose end date has passed (src/registry.ts publishedRegistry).
const { bundledRegistry, publishedRegistry, validateRegistry } = await distImport('registry.js');
await writeFile(join(outDir, 'registry/adapters.json'), `${JSON.stringify(validateRegistry(publishedRegistry(bundledRegistry)), null, 2)}\n`);

await mkdir(join(outDir, 'skills/grunt-status'), { recursive: true });
await copyFile('skills/grunt-status/SKILL.md', join(outDir, 'skills/grunt-status/SKILL.md'));
