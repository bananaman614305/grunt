import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PI_CONTEXT_MODULE_FILE = 'grunt-pi-context.mjs';

export async function bundlePiContext() {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    stdin: {
      contents: "export { createPiContext } from './pi-context.js';",
      resolveDir: dirname(fileURLToPath(import.meta.url))
    },
    bundle: true,
    write: false,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: true,
    // This bundle imports only Node built-ins, so there are no dependency notices to embed.
    legalComments: 'inline',
    banner: { js: '// Managed by Grunt: native Pi context management.' }
  });
  return outputFiles[0]!.text;
}
