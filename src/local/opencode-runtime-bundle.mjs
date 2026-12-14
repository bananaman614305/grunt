import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function bundleOpenCodeRuntimePlugin() {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    stdin: {
      contents: "export { default } from './opencode-runtime-plugin.js';",
      resolveDir: dirname(fileURLToPath(import.meta.url)),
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
