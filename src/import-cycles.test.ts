import { readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function moduleSpecifier(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
      return node.arguments[0];
    }
  }
}

function localSpecifiers(filename: string) {
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest);
  const dependencies = new Set<string>();
  function collect(node: ts.Node) {
    const specifier = moduleSpecifier(node);
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
      dependencies.add(specifier.text);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  return dependencies;
}

it('keeps local imports and re-exports under src acyclic', () => {
  const files = new Set(readdirSync('src', { recursive: true })
    .filter(file => /\.[cm]?[jt]s$/.test(file)).sort());
  const options = { moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true };
  const cache = ts.createModuleResolutionCache(process.cwd(), name => name, options);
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
    const filename = resolve('src', file);
    for (const specifier of localSpecifiers(filename)) {
      const { resolvedModule } = ts.resolveModuleName(specifier, filename, options, ts.sys, cache);
      if (!resolvedModule) continue;
      const dependency = relative('src', resolvedModule.resolvedFileName);
      if (files.has(dependency)) visit(dependency);
    }
    path.pop();
  }

  for (const file of files) visit(file);
  expect([...cycles]).toEqual([]);
});
