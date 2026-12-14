import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

function moduleSpecifier(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
      return node.arguments[0];
    }
  }
}

function typeOnly(node: ts.Node) {
  if (ts.isImportTypeNode(node)) return true;
  if (ts.isImportEqualsDeclaration(node)) return node.isTypeOnly;
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    const bindings = clause?.namedBindings;
    return clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings)
      && bindings.elements.length > 0 && bindings.elements.every(item => item.isTypeOnly));
  }
  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause;
    return node.isTypeOnly || (clause && ts.isNamedExports(clause)
      && clause.elements.length > 0 && clause.elements.every(item => item.isTypeOnly));
  }
  return false;
}

function localSpecifiers(filename: string) {
  const source = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest);
  const dependencies = new Map<string, boolean>();
  function collect(node: ts.Node) {
    const specifier = moduleSpecifier(node);
    if (specifier && ts.isStringLiteralLike(specifier) && specifier.text.startsWith('.')) {
      const runtime = !source.isDeclarationFile && !typeOnly(node);
      dependencies.set(specifier.text, runtime || dependencies.get(specifier.text) === true);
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
    for (const [specifier, runtime] of localSpecifiers(filename)) {
      const { resolvedModule } = ts.resolveModuleName(specifier, filename, options, ts.sys, cache);
      if (!resolvedModule) continue;
      const dependency = relative('src', resolvedModule.resolvedFileName);
      if (files.has(dependency)) visit(dependency);
      // A declaration can describe a separate JavaScript module. Follow both edges for value imports.
      if (runtime && /\.d\.[cm]?ts$/.test(dependency)) {
        let target: string;
        try { target = createRequire(filename).resolve(specifier); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND') continue;
          throw error;
        }
        const implementation = relative('src', target);
        if (files.has(implementation)) visit(implementation);
      }
    }
    path.pop();
  }

  for (const file of files) visit(file);
  expect([...cycles]).toEqual([]);
}, 30_000);

it('loads grant verification without the FreeApi provider client', () => {
  const options = { moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true };
  const loaded = new Set<string>();
  const visit = (file: string) => {
    if (loaded.has(file)) return;
    loaded.add(file);
    for (const [specifier, runtime] of localSpecifiers(file)) {
      if (!runtime) continue;
      const { resolvedModule } = ts.resolveModuleName(specifier, file, options, ts.sys);
      if (resolvedModule && !resolvedModule.resolvedFileName.includes('node_modules')) visit(resolvedModule.resolvedFileName);
    }
  };
  visit(resolve('src/local/grant-verification.ts'));
  expect([...loaded].map(file => relative('src', file))).not.toContain('local/free-api.ts');
});
