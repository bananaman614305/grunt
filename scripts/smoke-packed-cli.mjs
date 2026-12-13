import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const PROBE_SCRIPT = `
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [pkgDir, profileDir, mode] = process.argv.slice(1);
const harnessesUrl = pathToFileURL(join(pkgDir, 'dist/local/harnesses.js')).href;
const req = createRequire(join(pkgDir, 'dist/local/harnesses.js'));

// Prove dev-only bundling dependencies are unreachable from the packed install.
assert.throws(
  () => req.resolve('esbuild'),
  'packed install must not resolve devDependency esbuild'
);
assert.throws(
  () => req.resolve('web-tree-sitter/web-tree-sitter.wasm'),
  'packed install must not resolve devDependency web-tree-sitter'
);

const { configurePi, PI_SESSION_EXTENSION_FILE } = await import(harnessesUrl);

if (mode === 'expect-fail') {
  await assert.rejects(
    () => configurePi(19878, { env: { PI_CODING_AGENT_DIR: profileDir } }),
    'configurePi must fail when a packaged Pi asset is missing'
  );
  process.exit(0);
}

const { PI_AUDIT_MODULE_FILE } = await import(pathToFileURL(join(pkgDir, 'dist/local/pi-audit-bundle.js')).href);
const { PI_CONTEXT_MODULE_FILE } = await import(pathToFileURL(join(pkgDir, 'dist/local/pi-context-bundle.js')).href);
const { PI_RECEIPTS_MODULE_FILE } = await import(pathToFileURL(join(pkgDir, 'dist/local/pi-receipts-bundle.js')).href);
const { PI_GRAMMAR_SPECS, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE, PI_TOOLS_MODULE_FILE } = await import(
  pathToFileURL(join(pkgDir, 'dist/local/pi-tools-bundle.js')).href
);

const change = await configurePi(19878, { env: { PI_CODING_AGENT_DIR: profileDir } });
assert.equal(change.changed, true);

const models = JSON.parse(await readFile(join(profileDir, 'models.json'), 'utf8'));
assert.equal(models.providers?.grunt?.models?.[0]?.id, 'grunt');

const settings = JSON.parse(await readFile(join(profileDir, 'settings.json'), 'utf8'));
assert.ok(settings.compaction?.modelOverrides?.['grunt/grunt']);

const extensionsDir = join(profileDir, 'extensions');
const sessionSource = await readFile(join(extensionsDir, PI_SESSION_EXTENSION_FILE), 'utf8');
assert.match(sessionSource, /^\\/\\/ Managed by Grunt:/);

const standaloneModules = [
  [PI_AUDIT_MODULE_FILE, ['auditPiTurn']],
  [PI_CONTEXT_MODULE_FILE, ['createPiContext']],
  [PI_RECEIPTS_MODULE_FILE, ['PiReceipts', 'evaluatePiCompletionGate']],
  [PI_TOOLS_MODULE_FILE, ['registerGruntPiTools', 'createReadToolDefinition', 'createEditToolDefinition']],
];

for (const [fileName, expectedExports] of standaloneModules) {
  const filePath = join(extensionsDir, fileName);
  const text = await readFile(filePath, 'utf8');
  assert.match(text, /^\\/\\/ Managed by Grunt:/, fileName);
  const loaded = await import(pathToFileURL(filePath).href);
  for (const name of expectedExports) {
    assert.equal(typeof loaded[name], 'function', \`\${fileName} missing export \${name}\`);
  }
}

const wasmMagic = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
for (const spec of PI_GRAMMAR_SPECS) {
  const bytes = await readFile(join(extensionsDir, PI_GRAMMARS_DIR, spec.fileName));
  assert.ok(bytes.length > 4 && bytes.subarray(0, 4).equals(wasmMagic), \`invalid wasm: \${spec.fileName}\`);
}
const licenses = await readFile(join(extensionsDir, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE), 'utf8');
assert.ok(licenses.includes('web-tree-sitter'), 'missing grammar license notice');
`;

const root = await realpath(await mkdtemp(join(tmpdir(), 'grunt-packed-cli-smoke-')));
try {
  execFileSync(npm, ['pack', '--ignore-scripts', '--pack-destination', root], { cwd: repoRoot, stdio: 'pipe' });
  const archive = join(root, `${pkg.name}-${pkg.version}.tgz`);
  const unpackedRoot = join(root, 'unpacked');
  await mkdir(unpackedRoot, { recursive: true });
  execFileSync('tar', ['-xzf', archive, '-C', unpackedRoot], { stdio: 'pipe' });

  const pkgDir = join(unpackedRoot, 'package');
  for (const requiredFile of [
    'dist/local/main.js',
    'dist/local/harnesses.js',
    'dist/local/daemon.mjs',
    'dist/registry/adapters.json',
    'dist/skills/grunt-status/SKILL.md',
  ]) {
    const content = await readFile(join(pkgDir, requiredFile));
    assert.ok(content.length > 0, `empty or missing packaged file: ${requiredFile}`);
  }

  // Link only runtime dependencies from package.json so devDependencies (esbuild, tree-sitter-*) remain absent.
  const pkgNodeModules = join(pkgDir, 'node_modules');
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    const source = resolve(repoRoot, 'node_modules', dep);
    const target = join(pkgNodeModules, dep);
    await mkdir(dirname(target), { recursive: true });
    await symlink(source, target, 'dir');
  }

  const cliHome = join(root, 'cli-home');
  await mkdir(cliHome, { recursive: true });
  const helpOutput = execFileSync(process.execPath, [join(pkgDir, 'dist/local/main.js'), '--help'], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: cliHome,
      XDG_CONFIG_HOME: join(cliHome, 'xdg'),
      GRUNT_CONFIG_DIR: join(cliHome, 'grunt'),
    },
  });
  assert.match(helpOutput, /Usage: usegrunt/);

  // Positive check: packed dist/local/harnesses.js configures a fresh temp Pi profile using packaged assets only.
  execFileSync(process.execPath, ['--input-type=module', '-e', PROBE_SCRIPT, '--', pkgDir, join(root, 'pi-profile'), 'expect-pass'], {
    cwd: root,
    stdio: 'inherit',
  });

  // Negative checks: removing a packaged bundle or grammar must fail configurePi instead of using dev fallbacks.
  for (const [label, missingAsset] of [
    ['missing-bundle', 'dist/local/grunt-pi-receipts.mjs'],
    ['missing-grammar', 'dist/local/grunt-pi-grammars/tree-sitter-typescript.wasm'],
  ]) {
    const brokenPkgDir = join(root, label);
    await cp(pkgDir, brokenPkgDir, { recursive: true, verbatimSymlinks: true });
    await rm(join(brokenPkgDir, missingAsset));
    execFileSync(process.execPath, ['--input-type=module', '-e', PROBE_SCRIPT, '--', brokenPkgDir, join(root, `pi-${label}`), 'expect-fail'], {
      cwd: root,
      stdio: 'inherit',
    });
  }

  console.log(`Packed CLI and dist/local/harnesses.js smoke test passed for ${pkg.name}@${pkg.version}`);
} finally {
  await rm(root, { recursive: true, force: true });
}
