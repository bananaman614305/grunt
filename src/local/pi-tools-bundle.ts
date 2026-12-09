import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PI_TOOLS_MODULE_FILE = 'grunt-pi-tools.mjs';
export const PI_GRAMMARS_DIR = 'grunt-pi-grammars';
export const PI_GRAMMARS_LICENSE_FILE = 'LICENSES.txt';

export const PI_GRAMMAR_SPECS = [
  { fileName: 'web-tree-sitter.wasm', packageName: 'web-tree-sitter', specifier: 'web-tree-sitter/web-tree-sitter.wasm' },
  { fileName: 'tree-sitter-html.wasm', packageName: 'tree-sitter-html', specifier: 'tree-sitter-html/tree-sitter-html.wasm' },
  { fileName: 'tree-sitter-javascript.wasm', packageName: 'tree-sitter-javascript', specifier: 'tree-sitter-javascript/tree-sitter-javascript.wasm' },
  { fileName: 'tree-sitter-typescript.wasm', packageName: 'tree-sitter-typescript', specifier: 'tree-sitter-typescript/tree-sitter-typescript.wasm' },
  { fileName: 'tree-sitter-tsx.wasm', packageName: 'tree-sitter-typescript', specifier: 'tree-sitter-typescript/tree-sitter-tsx.wasm' },
  { fileName: 'tree-sitter-css.wasm', packageName: 'tree-sitter-css', specifier: 'tree-sitter-css/tree-sitter-css.wasm' },
  { fileName: 'tree-sitter-python.wasm', packageName: 'tree-sitter-python', specifier: 'tree-sitter-python/tree-sitter-python.wasm' },
] as const;

const packageDir = fileURLToPath(new URL('../../', import.meta.url));
const req = createRequire(import.meta.url);

async function readPackageLicense(directory: string, label: string): Promise<string> {
  const filename = (await readdir(directory)).find(name => /^licen[cs]e(?:\.[a-z]+)?$/i.test(name));
  if (!filename) throw new Error(`Missing license notice for ${label}`);
  return (await readFile(join(directory, filename), 'utf8')).trim();
}

export function resolvePiGrammarSource(fileName: string): string {
  const spec = PI_GRAMMAR_SPECS.find(item => item.fileName === fileName);
  if (!spec) throw new Error(`Unknown Pi grammar file: ${fileName}`);
  return req.resolve(spec.specifier);
}

export async function buildPiGrammarsLicenseNotice(): Promise<string> {
  const seen = new Set<string>();
  const uniqueSpecs = PI_GRAMMAR_SPECS.filter(spec => {
    if (seen.has(spec.packageName)) return false;
    seen.add(spec.packageName);
    return true;
  }).sort((a, b) => a.packageName.localeCompare(b.packageName));
  const notices = await Promise.all(uniqueSpecs.map(async spec => {
    const pkgDir = dirname(req.resolve(spec.specifier));
    const license = await readPackageLicense(pkgDir, spec.packageName);
    return `=== ${spec.packageName} ===\n${license}`;
  }));
  return `${notices.join('\n\n')}\n`;
}

export async function copyPiGrammars(targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await Promise.all(PI_GRAMMAR_SPECS.map(spec =>
    copyFile(req.resolve(spec.specifier), join(targetDir, spec.fileName))
  ));
  await writeFile(join(targetDir, PI_GRAMMARS_LICENSE_FILE), await buildPiGrammarsLicenseNotice(), { encoding: 'utf8', mode: 0o600 });
}

export async function bundlePiTools(): Promise<string> {
  const { build } = await import('esbuild');
  const { metafile, outputFiles } = await build({
    absWorkingDir: packageDir,
    stdin: {
      contents: "export { registerGruntPiTools, createReadToolDefinition, createEditToolDefinition } from './pi-tools.js';",
      resolveDir: dirname(fileURLToPath(import.meta.url)),
    },
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: true,
    banner: {
      js: `// Managed by Grunt: native Pi outline read and hash-anchored edit tools.
import { createRequire as gruntPiToolsCreateRequire } from 'node:module';
const require = gruntPiToolsCreateRequire(import.meta.url);`,
    },
  });
  const dependencies = new Set(Object.keys(metafile.inputs).flatMap(path =>
    path.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0] ?? []));
  const licenses = await Promise.all([...dependencies].sort().map(async dependency =>
    readPackageLicense(join(packageDir, dependency), dependency)
  ));
  return outputFiles[0]!.text + licenses.map(license => `\n/*!\n${license.replaceAll('*/', '* /')}\n*/\n`).join('');
}
