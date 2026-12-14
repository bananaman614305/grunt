import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PI_GRAMMARS_DIR, PI_GRAMMAR_SPECS, resolvePiGrammarAsset, resolvePiGrammarSource } from './pi-file-utils.js';

export { PI_GRAMMARS_DIR, PI_GRAMMAR_SPECS, resolvePiGrammarAsset, resolvePiGrammarSource };
export const PI_GRAMMARS_LICENSE_FILE = 'LICENSES.txt';

export const PI_BUNDLES = {
  audit: { file: 'grunt-pi-audit.mjs', entry: "export { auditPiTurn } from './pi-audit.js';", banner: '// Managed by Grunt: native Pi turn audit.' },
  context: { file: 'grunt-pi-context.mjs', entry: "export { createPiContext } from './pi-context.js';", banner: '// Managed by Grunt: native Pi context management.' },
  receipts: { file: 'grunt-pi-receipts.mjs', entry: "export { PiReceipts, evaluatePiCompletionGate } from './pi-receipts.js';", banner: '// Managed by Grunt: Pi execution receipts.' },
  tools: { file: 'grunt-pi-tools.mjs', entry: "export { registerGruntPiTools, createReadToolDefinition, createEditToolDefinition } from './pi-tools.js';", banner: '// Managed by Grunt: native Pi outline read and hash-anchored edit tools.' },
  session: { file: 'grunt-pi-session.mjs', entry: "export { default } from './pi-session.js';", banner: '// Managed by Grunt: Pi session runtime.' },
} as const;

export type PiBundleName = keyof typeof PI_BUNDLES;
export function stampPiModuleReferences(source: string): string {
  return (Object.entries(PI_BUNDLES) as Array<[PiBundleName, (typeof PI_BUNDLES)[PiBundleName]]>)
    .reduce((output, [name, bundle]) => output.replaceAll(`__PI_${name.toUpperCase()}_MODULE_FILE__`, bundle.file), source);
}
const packageDir = fileURLToPath(new URL('../../', import.meta.url));

async function readPackageLicense(directory: string, label: string): Promise<string> {
  const filename = (await readdir(directory)).find(name => /^licen[cs]e(?:\.[a-z]+)?$/i.test(name));
  if (!filename) throw new Error(`Missing license notice for ${label}`);
  return (await readFile(join(directory, filename), 'utf8')).trim();
}

export async function buildPiGrammarsLicenseNotice(): Promise<string> {
  const packages = [...new Set(PI_GRAMMAR_SPECS.map(spec => spec.packageName))].sort();
  const notices = await Promise.all(packages.map(async name => {
    const spec = PI_GRAMMAR_SPECS.find(item => item.packageName === name)!;
    return `=== ${name} ===\n${await readPackageLicense(dirname(resolvePiGrammarSource(spec.fileName)), name)}`;
  }));
  return `${notices.join('\n\n')}\n`;
}

export async function copyPiGrammars(targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await Promise.all(PI_GRAMMAR_SPECS.map(spec => copyFile(resolvePiGrammarSource(spec.fileName), join(targetDir, spec.fileName))));
  await writeFile(join(targetDir, PI_GRAMMARS_LICENSE_FILE), await buildPiGrammarsLicenseNotice(), { encoding: 'utf8', mode: 0o600 });
}

export async function bundlePiModule(name: PiBundleName): Promise<string> {
  const { build } = await import('esbuild');
  const spec = PI_BUNDLES[name];
  const { metafile, outputFiles } = await build({
    absWorkingDir: packageDir,
    stdin: { contents: spec.entry, resolveDir: dirname(fileURLToPath(import.meta.url)) },
    bundle: true, write: false, metafile: true, platform: 'node', target: 'node22', format: 'esm', minify: true,
    banner: { js: `${spec.banner}\nimport { createRequire as gruntPiCreateRequire } from 'node:module';\nconst require = gruntPiCreateRequire(import.meta.url);` },
  });
  const dependencies = new Set(Object.keys(metafile.inputs).flatMap(path => path.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0] ?? []));
  const licenses = await Promise.all([...dependencies].sort().map(dependency => readPackageLicense(join(packageDir, dependency), dependency)));
  return outputFiles[0]!.text + licenses.map(license => `\n/*!\n${license.replaceAll('*/', '* /')}\n*/\n`).join('');
}
