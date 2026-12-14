import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

it('keeps local imports and re-exports under src acyclic', () => {
  const files = new Set(readdirSync('src', { recursive: true })
    .filter(file => /\.[cm]?[jt]s$/.test(file)).sort());
  const visited = new Set<string>();
  const path: string[] = [];
  const cycles = new Set<string>();

  function visit(file: string) {
    const start = path.indexOf(file);
    if (start !== -1) {
      cycles.add([...path.slice(start), file].join(' -> '));
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    path.push(file);
    const source = readFileSync(join('src', file), 'utf8');
    for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
      if (!fileName.startsWith('.')) continue;
      const target = join(dirname(file), fileName);
      const dependency = target.replace(/\.([cm]?)js$/, '.$1ts');
      if (files.has(dependency)) visit(dependency);
      else if (files.has(target)) visit(target);
    }
    path.pop();
  }

  for (const file of files) visit(file);
  expect([...cycles]).toEqual([]);
});
