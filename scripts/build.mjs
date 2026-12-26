import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bundleOpenCodeRuntimePlugin } from '../src/local/opencode-runtime-bundle.mjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
// The write-only PostHog project key for release builds (docs/router.md#4-usage-telemetry).
const posthogKey = process.env.POSTHOG_PROJECT_KEY?.trim() ?? '';
if (posthogKey && !/^phc_[A-Za-z0-9_-]+$/.test(posthogKey)) throw new Error('POSTHOG_PROJECT_KEY must be a PostHog project key (phc_...)');

async function bundleDaemon(outfile, openCodePluginSource) {
  const pluginSource = openCodePluginSource ?? await bundleOpenCodeRuntimePlugin();
  const buildMarker = 'grunt-daemon-build-revision-placeholder';
  const output = await build({
    entryPoints: [fileURLToPath(new URL('../src/local/main.ts', import.meta.url))],
    outfile,
    write: false,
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
      GRUNT_BUNDLED_BUILD: JSON.stringify(buildMarker),
      GRUNT_POSTHOG_KEY: JSON.stringify(posthogKey),
      GRUNT_OPENCODE_RUNTIME_PLUGIN: JSON.stringify(pluginSource)
    },
    banner: { js: "import { createRequire as gruntCreateRequire } from 'node:module'; const require = gruntCreateRequire(import.meta.url);" },
  });
  const bundle = output.outputFiles[0].text;
  const marker = JSON.stringify(buildMarker);
  const offset = bundle.indexOf(marker);
  if (offset === -1 || offset !== bundle.lastIndexOf(marker)) throw new Error('Expected one daemon build revision placeholder');
  const revision = createHash('sha256').update(bundle).digest('hex');
  await mkdir(dirname(outfile), { recursive: true });
  await writeFile(outfile, bundle.replace(marker, JSON.stringify(revision)), { mode: 0o777 });
  // Match esbuild's executable shebang output, including when overwriting a file.
  const permissions = (await stat(outfile)).mode & 0o777;
  await chmod(outfile, permissions | ((permissions & 0o444) >> 2));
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
await copyFile('src/local/opencode-runtime-bundle.mjs', join(outDir, 'local/opencode-runtime-bundle.mjs'));
const openCodePluginSource = await bundleOpenCodeRuntimePlugin();
await writeFile(join(outDir, 'local/opencode-runtime-plugin.mjs'), openCodePluginSource);
// The CLI (usegrunt setup) runs the tsc output, so it gets the key as a module.
if (posthogKey) await writeFile(join(outDir, 'local/telemetry-key.js'), `export const POSTHOG_KEY = ${JSON.stringify(posthogKey)};\n`);
await bundleDaemon(join(outDir, 'local/daemon.mjs'), openCodePluginSource);
const { PI_BUNDLES, bundlePiModule, copyPiGrammars, PI_GRAMMARS_DIR } = await distImport('local/pi-bundles.js');
for (const [name, bundle] of Object.entries(PI_BUNDLES)) {
  await writeFile(join(outDir, 'local', bundle.file), await bundlePiModule(name));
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
