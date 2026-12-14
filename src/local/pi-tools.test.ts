import { execFileSync } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { generateOutline } from './pi-outline.js';
import { bundlePiModule, copyPiGrammars, PI_BUNDLES, PI_GRAMMAR_SPECS, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE } from './pi-bundles.js';
const PI_TOOLS_MODULE_FILE = PI_BUNDLES.tools.file;
import { createEditToolDefinition, createReadToolDefinition, hashLine, registerGruntPiTools, type PiToolDefinition } from './pi-tools.js';

let tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.map(d => rm(d, { recursive: true, force: true })));
  tempDirs = [];
});

function buildLargeHtmlFixture(): { html: string; expectedLines: Record<string, number> } {
  const lines: string[] = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <title>Fixture App</title>',
    '  <style>',
  ];
  const expectedLines: Record<string, number> = {};
  expectedLines['styleTag'] = lines.length;
  expectedLines['heroCss'] = lines.length + 1;
  lines.push('    .hero { display: flex; color: #111; }');
  expectedLines['mediaRule'] = lines.length + 1;
  lines.push('    @media (max-width: 640px) {');
  lines.push('      .hero { flex-direction: column; }');
  lines.push('    }');
  for (let i = 0; i < 120; i++) {
    lines.push(`    .item-${i} { margin: ${i % 8}px; }`);
  }
  lines.push('  </style>', '</head>', '<body>');
  expectedLines['headerTag'] = lines.length + 1;
  lines.push('  <header id="top-nav"><h1>Fixture</h1></header>');
  expectedLines['mainTag'] = lines.length + 1;
  lines.push('  <main id="workspace">');
  for (let i = 0; i < 140; i++) {
    lines.push(`    <p>Row ${i}</p>`);
  }
  lines.push('  </main>');
  expectedLines['jsonScript'] = lines.length + 1;
  lines.push('  <script type="application/json" id="boot-data">{"functionNotParsed": true}</script>');
  expectedLines['moduleScript'] = lines.length + 1;
  lines.push('  <script type="module">');
  expectedLines['storeClass'] = lines.length + 1;
  lines.push('    class AppStore {');
  expectedLines['storeMethod'] = lines.length + 1;
  lines.push('      getSnapshot() {');
  lines.push('        return { ok: true };');
  lines.push('      }');
  lines.push('    }');
  for (let i = 0; i < 60; i++) {
    lines.push(`    const pad_${i} = ${i};`);
  }
  expectedLines['renderFn'] = lines.length + 1;
  lines.push('    export function renderDashboard(root, state) {');
  lines.push('      if (!root) return null;');
  lines.push('      return state;');
  lines.push('    }');
  lines.push('  </script>', '</body>', '</html>', '');
  return { html: lines.join('\n'), expectedLines };
}

describe('pi-outline and pi-tools', () => {
  it('returns compact outline with exact parent line numbers for >300-line HTML with inline style & script', async () => {
    const dir = await makeTempDir('grunt-pi-outline-html-');
    const { html, expectedLines } = buildLargeHtmlFixture();
    await writeFile(join(dir, 'index.html'), html, 'utf8');

    const readTool = createReadToolDefinition({ cwd: dir });
    const res = await readTool.execute('c1', { path: 'index.html' }, undefined, undefined, { cwd: dir, model: { provider: 'grunt' } });
    expect(res.isError).toBeUndefined();
    const text = (res.content[0] as { text: string }).text;

    expect(text).toContain('[Outline of index.html');
    expect(text).toContain(`<style> [L${expectedLines['styleTag']}-`);
    expect(text).toContain(`.hero [L${expectedLines['heroCss']}]`);
    expect(text).toContain(`@media (max-width: 640px) [L${expectedLines['mediaRule']}-L${expectedLines['mediaRule']! + 2}]`);
    expect(text).toContain(`<header#top-nav> [L${expectedLines['headerTag']}]`);
    expect(text).toContain(`<main#workspace> [L${expectedLines['mainTag']}-`);
    expect(text).toContain(`<script type="module"> [L${expectedLines['moduleScript']}-`);
    expect(text).toContain(`class AppStore [L${expectedLines['storeClass']}-L${expectedLines['storeClass']! + 4}]`);
    expect(text).toContain(`getSnapshot() [L${expectedLines['storeMethod']}-L${expectedLines['storeMethod']! + 2}]`);
    expect(text).toContain(`export function renderDashboard(root, state) [L${expectedLines['renderFn']}-L${expectedLines['renderFn']! + 3}]`);
    expect(text).not.toContain('functionNotParsed');
    expect(text).not.toContain('Row 50');
  });

  it('outlines TypeScript, CSS, and Python >300-line files accurately via web-tree-sitter', async () => {
    const dir = await makeTempDir('grunt-pi-outline-langs-');
    const tsLines = [
      'import { readFile } from "node:fs/promises";',
      'export interface AppConfig { port: number; }',
      'export class ServiceRunner {',
      '  async start(cfg: AppConfig): Promise<void> {',
      '    console.log(cfg.port);',
      '  }',
      '}',
      ...Array.from({ length: 305 }, (_, i) => `const filler_${i} = ${i};`),
      'export function shutdownAll(): void {',
      '  return;',
      '}',
    ];
    await writeFile(join(dir, 'server.ts'), tsLines.join('\n'), 'utf8');

    const pyLines = [
      'import os',
      'class WorkerPool:',
      '    def run_task(self, idx: int) -> int:',
      '        return idx * 2',
      ...Array.from({ length: 305 }, (_, i) => `PAD_${i} = ${i}`),
      'async def main_entry() -> None:',
      '    pass',
    ];
    await writeFile(join(dir, 'worker.py'), pyLines.join('\n'), 'utf8');

    const readTool = createReadToolDefinition({ cwd: dir });
    const ctx = { cwd: dir, model: { provider: 'grunt' } };

    const tsText = ((await readTool.execute('t1', { path: 'server.ts' }, undefined, undefined, ctx)).content[0] as { text: string }).text;
    expect(tsText).toContain('export interface AppConfig [L2]');
    expect(tsText).toContain('export class ServiceRunner [L3-L7]');
    expect(tsText).toContain('async start(cfg: AppConfig): Promise<void> [L4-L6]');
    expect(tsText).toContain('export function shutdownAll(): void [L313-L315]');

    const pyText = ((await readTool.execute('t2', { path: 'worker.py' }, undefined, undefined, ctx)).content[0] as { text: string }).text;
    expect(pyText).toContain('class WorkerPool: [L2-L4]');
    expect(pyText).toContain('def run_task(self, idx: int) -> int: [L3-L4]');
    expect(pyText).toContain('async def main_entry() -> None: [L310-L311]');
  });

  it('falls back to deterministic zero-dep structural outliner when WASM dir is missing or language is unsupported', async () => {
    const dir = await makeTempDir('grunt-pi-outline-fallback-');
    const missingDir = join(dir, 'no-grammars-here');
    const { html, expectedLines } = buildLargeHtmlFixture();

    const htmlFallback = await generateOutline('index.html', html, { grammarsDir: missingDir });
    expect(htmlFallback).toContain('[Outline of index.html');
    expect(htmlFallback).toContain(`.hero [L${expectedLines['heroCss']}]`);
    expect(htmlFallback).toContain(`export function renderDashboard(root, state) [L${expectedLines['renderFn']}-L${expectedLines['renderFn']! + 3}]`);

    const md = [
      '# Architecture',
      ...Array.from({ length: 160 }, (_, i) => `Paragraph ${i}`),
      '## Storage Engine',
      ...Array.from({ length: 160 }, (_, i) => `Detail ${i}`),
      '# Appendix',
      'Notes',
    ].join('\n');
    const mdOutline = await generateOutline('README.md', md, { grammarsDir: missingDir });
    expect(mdOutline).toContain('# Architecture [L1-L322]');
    expect(mdOutline).toContain('## Storage Engine [L162-L322]');
    expect(mdOutline).toContain('# Appendix [L323-L324]');

    const rust = [
      'pub struct Engine {',
      '    port: u16,',
      '}',
      ...Array.from({ length: 305 }, (_, i) => `// line ${i}`),
      'pub async fn boot_engine() {',
      '    println!("boot");',
      '}',
    ].join('\n');
    const rustOutline = await generateOutline('main.rs', rust, { grammarsDir: missingDir });
    expect(rustOutline).toContain('pub struct Engine [L1-L3]');
    expect(rustOutline).toContain('pub async fn boot_engine() [L309-L311]');
  });

  it('tags <=300-line files, ranged slices, and full:true reads with LINE:HASH| and never drops long lines (#10775)', async () => {
    const dir = await makeTempDir('grunt-pi-read-hash-');
    const longLine = 'const bundle = "' + 'a'.repeat(5000) + '";';
    const smallLines = ['const alpha = 1;', longLine, 'const omega = 3;'];
    await writeFile(join(dir, 'small.js'), smallLines.join('\n') + '\n', 'utf8');

    const { html, expectedLines } = buildLargeHtmlFixture();
    await writeFile(join(dir, 'index.html'), html, 'utf8');

    const readTool = createReadToolDefinition({ cwd: dir });
    const ctx = { cwd: dir, model: { provider: 'grunt' } };

    const smallRes = (await readTool.execute('r1', { path: 'small.js' }, undefined, undefined, ctx)).content[0] as { text: string };
    const outLines = smallRes.text.split('\n');
    expect(outLines[0]).toBe(`1:${hashLine(smallLines[0]!)}|${smallLines[0]}`);
    expect(outLines[1]).toContain(`2:${hashLine(longLine)}|`);
    expect(outLines[1]).toContain('[... line 2 clipped at 2000/5018 chars]');
    expect(outLines[2]).toBe(`3:${hashLine(smallLines[2]!)}|${smallLines[2]}`);

    // Verify full-line hash from clipped line works in edit (#10775).
    const editTool = createEditToolDefinition({ cwd: dir });
    const clipEdit = await editTool.execute('e1', {
      path: 'small.js',
      edits: [{ startRef: `2:${hashLine(longLine)}`, content: 'const bundle = "compact";' }],
    }, undefined, undefined, ctx);
    expect(clipEdit.isError).toBeUndefined();
    expect(await readFile(join(dir, 'small.js'), 'utf8')).toBe('const alpha = 1;\nconst bundle = "compact";\nconst omega = 3;\n');

    // Verify ranged read on >300-line file and full:true override.
    const sliceRes = (await readTool.execute('r2', {
      path: 'index.html',
      offset: expectedLines['renderFn'],
      limit: 4,
    }, undefined, undefined, ctx)).content[0] as { text: string };
    expect(sliceRes.text).toContain(`${expectedLines['renderFn']}:${hashLine('    export function renderDashboard(root, state) {')}|    export function renderDashboard(root, state) {`);
    expect(sliceRes.text).toContain('more lines in file. Use offset=');

    const fullRes = (await readTool.execute('r3', { path: 'index.html', full: true }, undefined, undefined, ctx)).content[0] as { text: string };
    expect(fullRes.text).toContain(`1:${hashLine('<!DOCTYPE html>')}|<!DOCTYPE html>`);
  });

  it('applies multi-hunk hashline edits, insert_after, delete, strips leaked prefixes/banners (#11792), and preserves CRLF/BOM', async () => {
    const dir = await makeTempDir('grunt-pi-edit-hash-');
    const ctx = { cwd: dir, model: { provider: 'grunt' } };
    const readTool = createReadToolDefinition({ cwd: dir });
    const editTool = createEditToolDefinition({ cwd: dir });

    const originalLines = [
      'line one',
      'line two',
      'line three',
      'line four',
      'line five',
      'line six',
      'line seven',
    ];
    await writeFile(join(dir, 'notes.txt'), '\uFEFF' + originalLines.join('\r\n') + '\r\n', 'utf8');

    const ref = (ln: number) => `${ln}:${hashLine(originalLines[ln - 1]!)}`;
    const multiRes = await editTool.execute('e1', {
      path: 'notes.txt',
      edits: [
        {
          op: 'replace',
          startRef: ref(2),
          content: [
            `2:${hashLine('line two')}|updated two`,
            '[Showing lines 1-7 of 7. Use offset=8 to continue.]',
          ].join('\n'),
        },
        { op: 'insert_after', startRef: ref(4), content: 'inserted after four' },
        { op: 'delete', startRef: ref(6), endRef: ref(7) },
      ],
    }, undefined, undefined, ctx);
    expect(multiRes.isError).toBeUndefined();

    const updatedRaw = await readFile(join(dir, 'notes.txt'), 'utf8');
    expect(updatedRaw).toBe(
      '\uFEFF' + [
        'line one',
        'updated two',
        'line three',
        'line four',
        'inserted after four',
        'line five',
      ].join('\r\n') + '\r\n'
    );

    // Reject overlapping edits atomically without touching file.
    const h3 = hashLine('line three');
    const h4 = hashLine('line four');
    const overlapRes = await editTool.execute('e2', {
      path: 'notes.txt',
      edits: [
        { op: 'replace', startRef: `3:${h3}`, endRef: `4:${h4}`, content: 'a' },
        { op: 'delete', startRef: `4:${h4}` },
      ],
    }, undefined, undefined, ctx);
    expect(overlapRes.isError).toBe(true);
    expect((overlapRes.content[0] as { text: string }).text).toContain('overlaps');
    expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toBe(updatedRaw);

    // Reject stale hash atomically and return refreshed LINE:HASH| context.
    const staleRes = await editTool.execute('e3', {
      path: 'notes.txt',
      edits: [{ op: 'replace', startRef: '2:000', content: 'should not write' }],
    }, undefined, undefined, ctx);
    expect(staleRes.isError).toBe(true);
    const staleText = (staleRes.content[0] as { text: string }).text;
    expect(staleText).toContain('Hash mismatch');
    expect(staleText).toContain(`2:${hashLine('updated two')}|updated two`);
    expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toBe(updatedRaw);

    // Retrying with the refreshed hash succeeds, and legacy oldText/newText fallback also works.
    const retryRes = await editTool.execute('e4', {
      path: 'notes.txt',
      oldText: `2:${hashLine('updated two')}|updated two`,
      newText: 'final two',
    }, undefined, undefined, ctx);
    expect(retryRes.isError).toBeUndefined();
    expect(await readFile(join(dir, 'notes.txt'), 'utf8')).toContain('final two\r\n');

    // Sanity check readTool returns refreshed hashes.
    const readBack = (await readTool.execute('r4', { path: 'notes.txt' }, undefined, undefined, ctx)).content[0] as { text: string };
    expect(readBack.text).toContain(`2:${hashLine('final two')}|final two`);
  });

  it('gives non-Grunt providers standard plain read/edit behavior and passes through images on all providers', async () => {
    const dir = await makeTempDir('grunt-pi-non-grunt-');
    const { html } = buildLargeHtmlFixture();
    await writeFile(join(dir, 'index.html'), html, 'utf8');
    await writeFile(join(dir, 'plain.txt'), 'alpha\nbeta\ngamma\n', 'utf8');

    // Minimal valid 1x1 PNG (IHDR + IDAT).
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await writeFile(join(dir, 'shot.png'), Buffer.from(pngBase64, 'base64'));

    const readTool = createReadToolDefinition({ cwd: dir });
    const editTool = createEditToolDefinition({ cwd: dir });
    const anthropicCtx = { cwd: dir, model: { provider: 'anthropic', input: ['text', 'image'] } };
    const gruntCtx = { cwd: dir, model: { provider: 'grunt', input: ['text'] } };

    // Non-Grunt read returns raw text (no outline, no LINE:HASH|).
    const rawRead = (await readTool.execute('nr1', { path: 'index.html' }, undefined, undefined, anthropicCtx)).content[0] as { text: string };
    expect(rawRead.text).toBe(html);

    // Non-Grunt edit uses oldText/newText and rejects startRef hashline edits.
    const nonGruntHashEdit = await editTool.execute('ne1', {
      path: 'plain.txt',
      edits: [{ startRef: `1:${hashLine('alpha')}`, content: 'ALPHA' }],
    }, undefined, undefined, anthropicCtx);
    expect(nonGruntHashEdit.isError).toBe(true);

    const nonGruntLegacy = await editTool.execute('ne2', {
      path: 'plain.txt',
      oldText: 'beta',
      newText: 'BETA',
    }, undefined, undefined, anthropicCtx);
    expect(nonGruntLegacy.isError).toBeUndefined();
    expect(await readFile(join(dir, 'plain.txt'), 'utf8')).toBe('alpha\nBETA\ngamma\n');

    // Images return ImageContent for both Grunt and non-Grunt providers.
    for (const ctx of [gruntCtx, anthropicCtx]) {
      const imgRes = await readTool.execute('img', { path: 'shot.png' }, undefined, undefined, ctx);
      expect(imgRes.content).toEqual([
        { type: 'text', text: expect.stringContaining('Read image file [image/png]') },
        { type: 'image', data: pngBase64, mimeType: 'image/png' },
      ]);
    }
  });

  it('bundles grunt-pi-tools.mjs with license notices and executes cleanly with copied grammars', async () => {
    const dir = await makeTempDir('grunt-pi-bundle-exec-');
    const bundleText = await bundlePiModule('tools');
    expect(bundleText.startsWith('// Managed by Grunt:')).toBe(true);
    expect(bundleText).toContain('Permission is hereby granted, free of charge');

    const bundlePath = join(dir, PI_TOOLS_MODULE_FILE);
    const grammarsDir = join(dir, PI_GRAMMARS_DIR);
    await writeFile(bundlePath, bundleText, 'utf8');
    await copyPiGrammars(grammarsDir);

    const licenses = await readFile(join(grammarsDir, PI_GRAMMARS_LICENSE_FILE), 'utf8');
    for (const spec of PI_GRAMMAR_SPECS) {
      expect(licenses).toContain(spec.packageName);
    }

    const { html, expectedLines } = buildLargeHtmlFixture();
    await writeFile(join(dir, 'index.html'), html, 'utf8');

    const mod = await import(`${pathToFileURL(bundlePath).href}?b=${Date.now()}`) as {
      registerGruntPiTools: typeof registerGruntPiTools;
    };
    const tools = new Map<string, ReturnType<typeof createReadToolDefinition>>();
    mod.registerGruntPiTools({
      registerTool: (tool: unknown) => {
        const t = tool as ReturnType<typeof createReadToolDefinition>;
        tools.set(t.name, t);
      },
    });
    expect([...tools.keys()]).toEqual(['read', 'edit']);
    const outlineRes = await tools.get('read')!.execute('b1', { path: 'index.html' }, undefined, undefined, { cwd: dir, model: { provider: 'grunt' } });
    expect((outlineRes.content[0] as { text: string }).text).toContain(`export function renderDashboard(root, state) [L${expectedLines['renderFn']}-`);
  });

  it('atomically edits a long filename in the bundle and handles a rejected queued edit', async () => {
    const dir = await makeTempDir('grunt-pi-long-filename-');
    const bundlePath = join(dir, PI_TOOLS_MODULE_FILE);
    await writeFile(bundlePath, await bundlePiModule('tools'));

    execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import fs, { lstat, mkdir, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { join } from 'node:path';
      import { setImmediate } from 'node:timers/promises';

      const [bundle, cwd] = process.argv.slice(1);
      const { writeFile } = fs;
      let failWrite = false;
      fs.writeFile = async (...args) => {
        if (failWrite) throw Object.assign(new Error('Synthetic staging failure'), { code: 'EACCES' });
        return writeFile(...args);
      };
      syncBuiltinESMExports();
      const { createEditToolDefinition } = await import(bundle);
      const edit = createEditToolDefinition({ cwd });
      const path = 'é'.repeat(125) + 'a.txt';
      const target = join(cwd, path);
      const editFile = (file = path) => edit.execute('edit', { path: file, oldText: 'old text', newText: 'new text' },
        undefined, undefined, { cwd, model: { provider: 'grunt' } });

      const ordinary = 'ordinary.txt';
      const ordinaryTarget = join(cwd, ordinary);
      await writeFile(ordinaryTarget, 'old text\\n');
      failWrite = true;
      await assert.rejects(() => editFile(ordinary), { code: 'EACCES' });
      assert.equal(await readFile(ordinaryTarget, 'utf8'), 'old text\\n');
      failWrite = false;
      assert.equal((await editFile(ordinary)).isError, undefined);
      assert.equal(await readFile(ordinaryTarget, 'utf8'), 'new text\\n');
      await unlink(ordinaryTarget);

      await writeFile(target, 'old text\\n', { mode: 0o700 });
      const mode = (await lstat(target)).mode;
      assert.equal((await editFile()).isError, undefined);
      assert.equal(await readFile(target, 'utf8'), 'new text\\n');
      assert.equal((await lstat(target)).mode, mode);
      assert.deepEqual((await readdir(cwd)).sort(), ['${PI_TOOLS_MODULE_FILE}', path].sort());

      await unlink(target);
      await mkdir(target);
      await assert.rejects(editFile, { code: 'EISDIR' });
      await setImmediate();
      await rmdir(target);
      await writeFile(target, 'old text\\n');
      assert.equal((await editFile()).isError, undefined);
    `, pathToFileURL(bundlePath).href, dir], { timeout: 5000 });
  });

  it('rejects clipped-line markers before sanitizing and leaves long lines untouched', async () => {
    const dir = await makeTempDir('grunt-pi-clip-reject-');
    const longLine = 'const payload = "' + 'z'.repeat(5000) + '";';
    const original = `const a = 1;\n${longLine}\nconst b = 3;\n`;
    await writeFile(join(dir, 'long.js'), original, 'utf8');

    const readTool = createReadToolDefinition({ cwd: dir });
    const editTool = createEditToolDefinition({ cwd: dir });
    const ctx = { cwd: dir, model: { provider: 'grunt' } };

    const readOut = (await readTool.execute('r1', { path: 'long.js' }, undefined, undefined, ctx)).content[0] as { text: string };
    const clippedLine = readOut.text.split('\n')[1]!;
    expect(clippedLine).toContain('[... line 2 clipped at 2000/5019 chars]');

    // Hashline replace echoing the clipped line is rejected atomically.
    const rejectHash = await editTool.execute('e1', {
      path: 'long.js',
      edits: [
        { op: 'replace', startRef: `1:${hashLine('const a = 1;')}`, content: 'const a = 2;' },
        { op: 'replace', startRef: `2:${hashLine(longLine)}`, content: clippedLine },
      ],
    }, undefined, undefined, ctx);
    expect(rejectHash.isError).toBe(true);
    expect((rejectHash.content[0] as { text: string }).text).toContain('clipped-line marker');
    expect(await readFile(join(dir, 'long.js'), 'utf8')).toBe(original);

    // Legacy oldText/newText echoing a clip marker is also rejected atomically.
    const rejectLegacy = await editTool.execute('e2', {
      path: 'long.js',
      oldText: 'const a = 1;',
      newText: clippedLine,
    }, undefined, undefined, ctx);
    expect(rejectLegacy.isError).toBe(true);
    expect(await readFile(join(dir, 'long.js'), 'utf8')).toBe(original);
  });

  it('requires exact unique match for legacy Grunt edits and rejects overlapping matches without rewriting untouched lines', async () => {
    const dir = await makeTempDir('grunt-pi-legacy-exact-');
    const ctx = { cwd: dir, model: { provider: 'grunt' } };
    const editTool = createEditToolDefinition({ cwd: dir });

    const original = 'const quote = \u201Chello\u201D;   \nconst repeat = "aaa";\nconst target = "old";\n';
    await writeFile(join(dir, 'legacy.js'), original, 'utf8');

    // Fuzzy smart-quote / trailing-space mismatch must not rewrite line 1.
    const fuzzyMiss = await editTool.execute('e1', {
      path: 'legacy.js',
      oldText: 'const quote = "hello";',
      newText: 'const quote = "world";',
    }, undefined, undefined, ctx);
    expect(fuzzyMiss.isError).toBe(true);
    expect(await readFile(join(dir, 'legacy.js'), 'utf8')).toBe(original);

    // Overlapping match ("aa" in "aaa") must be rejected as non-unique.
    const overlapDup = await editTool.execute('e2', {
      path: 'legacy.js',
      oldText: 'aa',
      newText: 'bb',
    }, undefined, undefined, ctx);
    expect(overlapDup.isError).toBe(true);
    expect((overlapDup.content[0] as { text: string }).text).toContain('Found 2 occurrences');
    expect(await readFile(join(dir, 'legacy.js'), 'utf8')).toBe(original);

    // Exact unique match (even with echoed LINE:HASH| prefix) succeeds without altering untouched line 1.
    const exactOk = await editTool.execute('e3', {
      path: 'legacy.js',
      oldText: `3:${hashLine('const target = "old";')}|const target = "old";`,
      newText: 'const target = "new";',
    }, undefined, undefined, ctx);
    expect(exactOk.isError).toBeUndefined();
    expect(await readFile(join(dir, 'legacy.js'), 'utf8')).toBe(
      'const quote = \u201Chello\u201D;   \nconst repeat = "aaa";\nconst target = "new";\n'
    );
  });

  it('preserves per-line separators in mixed LF/CRLF files and resolves symlinks for locking and atomic writes', async () => {
    const dir = await makeTempDir('grunt-pi-mixed-eol-symlink-');
    const ctx = { cwd: dir, model: { provider: 'grunt' } };
    const editTool = createEditToolDefinition({ cwd: dir });

    const realTarget = join(dir, 'target.txt');
    const linkA = join(dir, 'alias-a.txt');
    const linkB = join(dir, 'alias-b.txt');
    // Line 1: LF, Line 2: CRLF, Line 3: CRLF, Line 4: LF.
    await writeFile(realTarget, 'one\ntwo\r\nthree\r\nfour\n', 'utf8');
    await symlink(realTarget, linkA);
    await symlink(realTarget, linkB);

    const res = await editTool.execute('e1', {
      path: 'alias-a.txt',
      edits: [{ op: 'replace', startRef: `2:${hashLine('two')}`, content: 'TWO' }],
    }, undefined, undefined, ctx);
    expect(res.isError).toBeUndefined();
    expect(await readFile(realTarget, 'utf8')).toBe('one\nTWO\r\nthree\r\nfour\n');
    expect((await lstat(linkA)).isSymbolicLink()).toBe(true);
    expect(await realpath(linkA)).toBe(await realpath(realTarget));

    // Concurrent edits through linkA, linkB, and realTarget must serialize on one queue without losing updates.
    const [r1, r2] = await Promise.all([
      editTool.execute('c1', {
        path: 'alias-a.txt',
        edits: [{ op: 'replace', startRef: `1:${hashLine('one')}`, content: 'ONE' }],
      }, undefined, undefined, ctx),
      editTool.execute('c2', {
        path: 'alias-b.txt',
        edits: [{ op: 'replace', startRef: `4:${hashLine('four')}`, content: 'FOUR' }],
      }, undefined, undefined, ctx),
    ]);
    expect(r1.isError).toBeUndefined();
    expect(r2.isError).toBeUndefined();
    expect(await readFile(realTarget, 'utf8')).toBe('ONE\nTWO\r\nthree\r\nFOUR\n');
  });

  it('discovers deeply nested HTML <style> and <script> blocks past presentation depth limit', async () => {
    const dir = await makeTempDir('grunt-pi-deep-html-');
    const lines: string[] = [
      '<!DOCTYPE html>',
      '<html>',
      '<body>',
      '<div id="l1"><div id="l2"><div id="l3"><div id="l4"><div id="l5"><div id="l6">',
    ];
    const styleLine = lines.length + 1;
    lines.push('  <style>', '    .deep-card { color: teal; }', '  </style>');
    for (let i = 0; i < 305; i++) lines.push(`  <span>${i}</span>`);
    const scriptLine = lines.length + 1;
    lines.push('  <script>', '    function deepInit() { return 42; }', '  </script>');
    lines.push('</div></div></div></div></div></div>', '</body>', '</html>');
    await writeFile(join(dir, 'deep.html'), lines.join('\n') + '\n', 'utf8');

    const outline = await generateOutline('deep.html', lines.join('\n') + '\n');
    expect(outline).toContain(`<style> [L${styleLine}-L${styleLine + 2}]`);
    expect(outline).toContain(`.deep-card [L${styleLine + 1}]`);
    expect(outline).toContain(`<script> [L${scriptLine}-L${scriptLine + 2}]`);
    expect(outline).toContain(`function deepInit() [L${scriptLine + 1}]`);
  });

  it('honors full: true past 2000 lines and 50KB while keeping individual >2KB line clipping', async () => {
    const dir = await makeTempDir('grunt-pi-full-read-');
    const longLine = 'const big = "' + 'x'.repeat(3000) + '";';
    const lines = [
      longLine,
      ...Array.from({ length: 1999 }, (_, i) => `const line_${i + 2} = "${'y'.repeat(30)}_${i + 2}";`),
      'const final_line_2001 = "tail";',
    ];
    expect(lines).toHaveLength(2001);
    await writeFile(join(dir, 'large.js'), lines.join('\n') + '\n', 'utf8');

    const readTool = createReadToolDefinition({ cwd: dir });
    const res = await readTool.execute('r1', { path: 'large.js', full: true }, undefined, undefined, {
      cwd: dir,
      model: { provider: 'grunt' },
    });
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain(`1:${hashLine(longLine)}|`);
    expect(text).toContain('[... line 1 clipped at 2000/3015 chars]');
    expect(text).toContain(`2001:${hashLine('const final_line_2001 = "tail";')}|const final_line_2001 = "tail";`);
    expect(text).not.toContain('Use offset=');
  });

  it('delegates to nativePi tools and swaps tool definitions on session_start/model_select for non-Grunt models', async () => {
    const dir = await makeTempDir('grunt-pi-native-swap-');
    const tools = new Map<string, PiToolDefinition<never>>();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();

    const nativeReadExecute = async () => ({
      content: [{ type: 'text' as const, text: 'native-read-result' }],
      details: { native: true },
    });
    const nativeEditExecute = async () => ({
      content: [{ type: 'text' as const, text: 'native-edit-result' }],
      details: { diff: '-1 a\n+1 b', patch: '@@ -1 +1 @@\n-a\n+b', firstChangedLine: 1 },
    });

    const nativeReadDef: PiToolDefinition<never> = {
      name: 'read',
      label: 'read',
      description: 'Native read description',
      promptSnippet: 'Read file contents',
      promptGuidelines: ['Use read to examine files instead of cat or sed.'],
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      execute: nativeReadExecute,
    };
    const nativeEditDef: PiToolDefinition<never> = {
      name: 'edit',
      label: 'edit',
      description: 'Native edit description',
      promptSnippet: 'Make precise file edits with exact text replacement',
      promptGuidelines: ['Use edit for precise changes (edits[].oldText must match exactly)'],
      parameters: { type: 'object', properties: { path: { type: 'string' }, edits: { type: 'array' } }, required: ['path', 'edits'] },
      execute: nativeEditExecute,
    };

    registerGruntPiTools({
      on: (event, handler) => { handlers.set(event, handler as (...args: unknown[]) => unknown); },
      registerTool: tool => { tools.set(tool.name, tool); },
      getSettings: () => ({ images: { autoResize: false } }),
    }, {
      cwd: dir,
      nativePi: {
        createReadToolDefinition: () => nativeReadDef,
        createEditToolDefinition: () => nativeEditDef,
      },
    });

    // Initially registered with Grunt definitions.
    expect(tools.get('read')?.promptGuidelines.join(' ')).toContain('LINE:HASH');

    // session_start with non-Grunt swaps to native definitions and strips hashline guidelines.
    handlers.get('session_start')!({}, { cwd: dir, model: { provider: 'anthropic' } });
    expect(tools.get('read')).toBe(nativeReadDef);
    expect(tools.get('edit')).toBe(nativeEditDef);
    expect(tools.get('edit')?.promptGuidelines.join(' ')).not.toContain('LINE:HASH');
    const editRes = await tools.get('edit')!.execute('1', {} as never);
    expect(editRes.details).toEqual({ diff: '-1 a\n+1 b', patch: '@@ -1 +1 @@\n-a\n+b', firstChangedLine: 1 });

    // model_select back to grunt restores Grunt tools.
    handlers.get('model_select')!({ model: { provider: 'grunt' } }, { cwd: dir });
    expect(tools.get('read')?.promptGuidelines.join(' ')).toContain('LINE:HASH');
    expect(tools.get('edit')?.promptGuidelines.join(' ')).toContain('startRef');
  });

  it('preserves blank lines across CR/LF boundaries and EOF no-newline state on deletion with matching refreshed anchors', async () => {
    const dir = await makeTempDir('grunt-pi-delete-eol-');
    const ctx = { cwd: dir, model: { provider: 'grunt' } };
    const readTool = createReadToolDefinition({ cwd: dir });
    const editTool = createEditToolDefinition({ cwd: dir });

    // Case 1: deleting `remove` from `one\rremove\n\nthree\n` must preserve the blank line and match fresh read anchors.
    await writeFile(join(dir, 'cr-blank.txt'), 'one\rremove\n\nthree\n', 'utf8');
    const crEditRes = await editTool.execute('d1', {
      path: 'cr-blank.txt',
      edits: [{ op: 'delete', startRef: `2:${hashLine('remove')}` }],
    }, undefined, undefined, ctx);
    expect(crEditRes.isError).toBeUndefined();
    const crEditText = (crEditRes.content[0] as { text: string }).text;
    const crFreshRead = ((await readTool.execute('r1', { path: 'cr-blank.txt' }, undefined, undefined, ctx)).content[0] as { text: string }).text;
    expect(crFreshRead).toBe([
      `1:${hashLine('one')}|one`,
      `2:${hashLine('')}|`,
      `3:${hashLine('three')}|three`,
    ].join('\n'));
    expect(crEditText).toContain(crFreshRead);

    // Case 2: deleting last line `two` from `one\r\ntwo` must not introduce a trailing newline and must match fresh read anchors.
    await writeFile(join(dir, 'no-eof-nl.txt'), 'one\r\ntwo', 'utf8');
    const eofEditRes = await editTool.execute('d2', {
      path: 'no-eof-nl.txt',
      edits: [{ op: 'delete', startRef: `2:${hashLine('two')}` }],
    }, undefined, undefined, ctx);
    expect(eofEditRes.isError).toBeUndefined();
    expect(await readFile(join(dir, 'no-eof-nl.txt'), 'utf8')).toBe('one');
    const eofEditText = (eofEditRes.content[0] as { text: string }).text;
    const eofFreshRead = ((await readTool.execute('r2', { path: 'no-eof-nl.txt' }, undefined, undefined, ctx)).content[0] as { text: string }).text;
    expect(eofFreshRead).toBe(`1:${hashLine('one')}|one`);
    expect(eofEditText).toContain(eofFreshRead);

    // Case 3: deleting `two` from `one\n\ntwo` retains the separator needed for the surviving blank line and matches fresh read anchors.
    await writeFile(join(dir, 'blank-before-eof.txt'), 'one\n\ntwo', 'utf8');
    const blankEofRes = await editTool.execute('d3', {
      path: 'blank-before-eof.txt',
      edits: [{ op: 'delete', startRef: `3:${hashLine('two')}` }],
    }, undefined, undefined, ctx);
    expect(blankEofRes.isError).toBeUndefined();
    expect(await readFile(join(dir, 'blank-before-eof.txt'), 'utf8')).toBe('one\n\n');
    const blankEofText = (blankEofRes.content[0] as { text: string }).text;
    const blankFreshRead = ((await readTool.execute('r3', { path: 'blank-before-eof.txt' }, undefined, undefined, ctx)).content[0] as { text: string }).text;
    expect(blankFreshRead).toBe([
      `1:${hashLine('one')}|one`,
      `2:${hashLine('')}|`,
    ].join('\n'));
    expect(blankEofText).toContain(blankFreshRead);

    // Case 4: deleting `two` and `three` from `one\ntwo\nthree` in separate batch operations preserves no trailing newline.
    await writeFile(join(dir, 'batch-eof-nl.txt'), 'one\ntwo\nthree', 'utf8');
    const batchEofRes = await editTool.execute('d4', {
      path: 'batch-eof-nl.txt',
      edits: [
        { op: 'delete', startRef: `2:${hashLine('two')}` },
        { op: 'delete', startRef: `3:${hashLine('three')}` },
      ],
    }, undefined, undefined, ctx);
    expect(batchEofRes.isError).toBeUndefined();
    expect(await readFile(join(dir, 'batch-eof-nl.txt'), 'utf8')).toBe('one');
    const batchEofText = (batchEofRes.content[0] as { text: string }).text;
    const batchFreshRead = ((await readTool.execute('r4', { path: 'batch-eof-nl.txt' }, undefined, undefined, ctx)).content[0] as { text: string }).text;
    expect(batchFreshRead).toBe(`1:${hashLine('one')}|one`);
    expect(batchEofText).toContain(batchFreshRead);

    // Case 5: adjacent legacy edits on `a\rX\nb` replacing `a\n` -> `A` and deleting `X` write `A\nb` without an extra blank line.
    await writeFile(join(dir, 'legacy-adjacent.txt'), 'a\rX\nb', 'utf8');
    const legacyAdjRes = await editTool.execute('d5', {
      path: 'legacy-adjacent.txt',
      edits: [
        { oldText: 'a\n', newText: 'A' },
        { oldText: 'X', newText: '' },
      ],
    }, undefined, undefined, ctx);
    expect(legacyAdjRes.isError).toBeUndefined();
    expect(await readFile(join(dir, 'legacy-adjacent.txt'), 'utf8')).toBe('A\nb');
  });
});
