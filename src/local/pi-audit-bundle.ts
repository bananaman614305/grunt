import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PI_AUDIT_MODULE_FILE = 'grunt-pi-audit.mjs';

export async function bundlePiAudit() {
  const { build } = await import('esbuild');
  const packageDir = fileURLToPath(new URL('../../', import.meta.url));
  const { metafile, outputFiles } = await build({
    absWorkingDir: packageDir,
    stdin: {
      contents: "export { auditPiTurn } from 'veritaserum/pi';",
      resolveDir: dirname(fileURLToPath(import.meta.url))
    },
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: true,
    // Veritaserum's local telemetry otherwise stores excerpts of assistant replies.
    define: { 'process.env.VS_TELEMETRY_PATH': 'gruntPiTelemetrySink' },
    banner: {
      js: `// Managed by Grunt: native Pi turn audit.
import { createRequire as gruntPiCreateRequire } from 'node:module';
import { devNull as gruntPiTelemetrySink } from 'node:os';
const require = gruntPiCreateRequire(import.meta.url);`
    }
  });
  // The bundle travels independently of node_modules, including its license notices.
  const dependencies = new Set(Object.keys(metafile.inputs).flatMap(path =>
    path.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0] ?? []));
  const licenses = await Promise.all([...dependencies].sort().map(async dependency => {
    const directory = join(packageDir, dependency);
    const filename = (await readdir(directory)).find(name => /^licen[cs]e(?:\.[a-z]+)?$/i.test(name));
    if (!filename) throw new Error(`Missing license notice for ${dependency}`);
    return (await readFile(join(directory, filename), 'utf8')).trim();
  }));
  return outputFiles[0]!.text + licenses.map(license => `\n/*!\n${license.replaceAll('*/', '* /')}\n*/\n`).join('');
}
