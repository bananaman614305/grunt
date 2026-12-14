import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

// Minimal valid WASM header (magic + version 1) with no module sections: passes magic checks, fails execution.
const HEADER_ONLY_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

const PROBE_SCRIPT = `
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [pkgDir, profileDir, fixturesDir, mode] = process.argv.slice(1);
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

if (mode === 'expect-fail-configure') {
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

async function writeOutlineFixtures(dir) {
  await mkdir(dir, { recursive: true });
  const pad = (prefix, count = 315) => Array.from({ length: count }, (_, i) => \`\${prefix} pad \${i + 1}\`).join('\\n');

  // Every fixture exceeds 300 lines and uses syntax whose outline entries require Tree-sitter
  // rather than the zero-dependency regex/brace or line-chunk fallbacks.
  const fixtures = [
    {
      name: 'sample.ts',
      content: [
        "import { alpha } from './alpha.js';",
        "import { beta } from './beta.js';",
        '',
        'export abstract class PackedEngine {',
        '  abstract run(input: string): Promise<void>;',
        '}',
        '',
        'export const computeScore = (',
        '  value: number,',
        '): number =>',
        '  value + alpha + beta;',
        '',
        pad('//'),
      ].join('\\n'),
      expected: ['imports (2) [L1-L2]', 'export abstract class PackedEngine [L4-L6]', '  abstract run(input: string): Promise<void> [L5]', 'export const computeScore = ( [L8-L11]'],
    },
    {
      name: 'sample.tsx',
      content: [
        "import { alpha } from './alpha.js';",
        "import { beta } from './beta.js';",
        '',
        'export const Panel = (',
        '  props: { title: string },',
        ') => (',
        '  <section>{props.title}{alpha}{beta}</section>',
        ');',
        '',
        pad('//'),
      ].join('\\n'),
      expected: ['imports (2) [L1-L2]', 'export const Panel = ('],
    },
    {
      name: 'sample.js',
      content: [
        "import { one } from './one.js';",
        "import { two } from './two.js';",
        '',
        'export const formatRow = (',
        '  row,',
        ') =>',
        '  String(row) + one + two;',
        '',
        pad('//'),
      ].join('\\n'),
      expected: ['imports (2) [L1-L2]', 'export const formatRow = ('],
    },
    {
      name: 'sample.py',
      content: [
        'import os',
        'import sys',
        '',
        '@decorator',
        'def run_task():',
        '    return os.name + sys.platform',
        '',
        pad('#'),
      ].join('\\n'),
      expected: ['imports (2) [L1-L2]', 'def run_task(): [L4-L6]'],
    },
    {
      name: 'sample.css',
      content: [
        '.card-header,',
        '.card-footer',
        '{',
        '  color: black;',
        '}',
        '',
        Array.from({ length: 315 }, (_, i) => \`/* pad \${i + 1} */\`).join('\\n'),
      ].join('\\n'),
      expected: ['.card-header, .card-footer [L1-L5]'],
    },
    {
      name: 'sample.html',
      content: [
        '<dialog id="confirm" class="modal">',
        '  <div id="app" class="shell">',
        '    <p>ok</p>',
        '  </div>',
        '</dialog>',
        '',
        Array.from({ length: 315 }, (_, i) => \`<!-- pad \${i + 1} -->\`).join('\\n'),
      ].join('\\n'),
      expected: ['<dialog#confirm.modal>', '<div#app.shell>'],
    },
  ];

  for (const fixture of fixtures) {
    await writeFile(join(dir, fixture.name), fixture.content, 'utf8');
  }
  return fixtures;
}

async function verifyInstalledProfile() {
  const models = JSON.parse(await readFile(join(profileDir, 'models.json'), 'utf8'));
  assert.equal(models.providers?.grunt?.models?.[0]?.id, 'grunt');

  const settings = JSON.parse(await readFile(join(profileDir, 'settings.json'), 'utf8'));
  assert.ok(settings.compaction?.modelOverrides?.['grunt/grunt']);

  const extensionsDir = join(profileDir, 'extensions');
  const sessionPath = join(extensionsDir, PI_SESSION_EXTENSION_FILE);
  const sessionSource = await readFile(sessionPath, 'utf8');
  assert.match(sessionSource, /^\\/\\/ Managed by Grunt:/);

  const generation = /^const runtimeBase = '[.]\\/grunt-pi-runtime\\/([a-f0-9]{64})\\/';$/m.exec(sessionSource);
  assert.ok(generation, 'missing managed runtime generation in the installed session extension');
  const runtimeDir = join(extensionsDir, 'grunt-pi-runtime', generation[1]);
  const standaloneModules = [
    [PI_AUDIT_MODULE_FILE, ['auditPiTurn']],
    [PI_CONTEXT_MODULE_FILE, ['createPiContext']],
    [PI_RECEIPTS_MODULE_FILE, ['PiReceipts', 'evaluatePiCompletionGate']],
    [PI_TOOLS_MODULE_FILE, ['registerGruntPiTools', 'createReadToolDefinition', 'createEditToolDefinition']],
  ];

  for (const [fileName, expectedExports] of standaloneModules) {
    const filePath = join(runtimeDir, fileName);
    const text = await readFile(filePath, 'utf8');
    assert.match(text, /^\\/\\/ Managed by Grunt:/, fileName);
    const loaded = await import(pathToFileURL(filePath).href);
    for (const name of expectedExports) {
      assert.equal(typeof loaded[name], 'function', \`\${fileName} missing export \${name}\`);
    }
  }

  const wasmMagic = Buffer.from([0x00, 0x61, 0x73, 0x6d]);
  for (const spec of PI_GRAMMAR_SPECS) {
    const bytes = await readFile(join(runtimeDir, PI_GRAMMARS_DIR, spec.fileName));
    assert.ok(bytes.length > 4 && bytes.subarray(0, 4).equals(wasmMagic), \`invalid wasm: \${spec.fileName}\`);
  }
  const licenses = await readFile(join(runtimeDir, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE), 'utf8');
  assert.ok(licenses.includes('web-tree-sitter'), 'missing grammar license notice');

  // Load the generated session extension and assert it wires up managed read and edit tools.
  const sessionMod = await import(pathToFileURL(sessionPath).href);
  assert.equal(typeof sessionMod.default, 'function', \`\${PI_SESSION_EXTENSION_FILE} missing default export\`);
  const registeredTools = new Map();
  const pi = {
    on() {},
    registerTool(tool) {
      registeredTools.set(tool.name, tool);
    },
  };
  await sessionMod.default(pi);
  for (const toolName of ['read', 'edit', 'look', 'web_search', 'web_fetch']) {
    const tool = registeredTools.get(toolName);
    assert.ok(tool && typeof tool.execute === 'function', \`\${PI_SESSION_EXTENSION_FILE} did not register tool \${toolName}\`);
  }

  // Run the registered read tool against Tree-sitter-dependent fixtures for every packaged grammar.
  const fixtures = await writeOutlineFixtures(fixturesDir);
  const readTool = registeredTools.get('read');
  const ctx = { cwd: fixturesDir, model: { provider: 'grunt' } };
  for (const fixture of fixtures) {
    const result = await readTool.execute(\`smoke-\${fixture.name}\`, { path: fixture.name }, undefined, undefined, ctx);
    assert.equal(result?.details?.outlined, true, \`expected outline mode for \${fixture.name}\`);
    const text = result?.content?.find(part => part.type === 'text')?.text ?? '';
    assert.match(text, /^\\[Outline of /, \`missing outline header for \${fixture.name}\`);
    assert.doesNotMatch(text, /^lines 1-100 \\[L1-L100\\]$/m, \`fell back to line chunks for \${fixture.name}\`);
    for (const needle of fixture.expected) {
      assert.ok(text.includes(needle), \`expected Tree-sitter outline entry \${JSON.stringify(needle)} in \${fixture.name}, got:\\n\${text}\`);
    }
  }
}

const change = await configurePi(19878, { env: { PI_CODING_AGENT_DIR: profileDir } });
assert.equal(change.changed, true);

if (mode === 'expect-fail-broken-session-import') {
  const sessionPath = join(profileDir, 'extensions', PI_SESSION_EXTENSION_FILE);
  const original = await readFile(sessionPath, 'utf8');
  const mutated = original.replace(PI_TOOLS_MODULE_FILE, 'missing-pi-tools.mjs');
  assert.notEqual(mutated, original, 'failed to mutate tools import in generated session extension');
  await writeFile(sessionPath, mutated, 'utf8');
  await assert.rejects(
    () => verifyInstalledProfile(),
    'verification must fail when the session extension tools import is broken'
  );
  process.exit(0);
}

if (mode === 'expect-fail-verify') {
  await assert.rejects(
    () => verifyInstalledProfile(),
    'verification must fail when packaged WASM grammars are unusable'
  );
  process.exit(0);
}

await verifyInstalledProfile();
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

  // Positive check: packed dist/local/harnesses.js configures a fresh temp Pi profile,
  // grunt-session.js registers read/edit, and read produces Tree-sitter outlines for all grammars.
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', PROBE_SCRIPT, '--', pkgDir, join(root, 'pi-profile'), join(root, 'fixtures'), 'expect-pass'],
    { cwd: root, stdio: 'inherit' }
  );

  // Negative checks (missing packaged assets): removing a bundle or grammar must fail configurePi.
  for (const [label, missingAsset] of [
    ['missing-bundle', 'dist/local/grunt-pi-receipts.mjs'],
    ['missing-grammar', 'dist/local/grunt-pi-grammars/tree-sitter-typescript.wasm'],
  ]) {
    const brokenPkgDir = join(root, label);
    await cp(pkgDir, brokenPkgDir, { recursive: true, verbatimSymlinks: true });
    await rm(join(brokenPkgDir, missingAsset));
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', PROBE_SCRIPT, '--', brokenPkgDir, join(root, `pi-${label}`), join(root, `fixtures-${label}`), 'expect-fail-configure'],
      { cwd: root, stdio: 'inherit' }
    );
  }

  // Negative check (broken session extension import): redirecting the tools import must fail verification.
  execFileSync(
    process.execPath,
    ['--input-type=module', '-e', PROBE_SCRIPT, '--', pkgDir, join(root, 'pi-broken-session'), join(root, 'fixtures-broken-session'), 'expect-fail-broken-session-import'],
    { cwd: root, stdio: 'inherit' }
  );

  // Negative checks (unusable header-only WASM): corrupting core or grammar WASM must fail outline verification.
  for (const [label, wasmAsset] of [
    ['broken-core-wasm', 'dist/local/grunt-pi-grammars/web-tree-sitter.wasm'],
    ['broken-ts-wasm', 'dist/local/grunt-pi-grammars/tree-sitter-typescript.wasm'],
  ]) {
    const brokenPkgDir = join(root, label);
    await cp(pkgDir, brokenPkgDir, { recursive: true, verbatimSymlinks: true });
    await writeFile(join(brokenPkgDir, wasmAsset), HEADER_ONLY_WASM);
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', PROBE_SCRIPT, '--', brokenPkgDir, join(root, `pi-${label}`), join(root, `fixtures-${label}`), 'expect-fail-verify'],
      { cwd: root, stdio: 'inherit' }
    );
  }

  console.log(`Packed CLI and dist/local/harnesses.js smoke test passed for ${pkg.name}@${pkg.version}`);
} finally {
  await rm(root, { recursive: true, force: true });
}
