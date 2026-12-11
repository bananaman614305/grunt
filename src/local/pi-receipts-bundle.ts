import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PI_RECEIPTS_MODULE_FILE = 'grunt-pi-receipts.mjs';

export async function bundlePiReceipts() {
  const { build } = await import('esbuild');
  const packageDir = fileURLToPath(new URL('../../', import.meta.url));
  const { metafile, outputFiles } = await build({
    absWorkingDir: packageDir,
    stdin: {
      contents: "export { PiReceipts, evaluatePiCompletionGate } from './pi-receipts.js';",
      resolveDir: dirname(fileURLToPath(import.meta.url))
    },
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: true,
    banner: {
      js: '// Managed by Grunt: Pi execution receipts.'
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
