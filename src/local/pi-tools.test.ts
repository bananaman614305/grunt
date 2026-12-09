import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { generateOutline } from './pi-outline.js';
import { bundlePiTools, copyPiGrammars, PI_GRAMMAR_SPECS, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE, PI_TOOLS_MODULE_FILE } from './pi-tools-bundle.js';
import { createEditToolDefinition, createReadToolDefinition, hashLine, type registerGruntPiTools } from './pi-tools.js';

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
    const bundleText = await bundlePiTools();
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
});
