import { accessSync, constants } from 'node:fs';
import { createRequire } from 'node:module';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language, Parser, type Node as SyntaxNode } from 'web-tree-sitter';

export type OutlineGrammarName = 'html' | 'javascript' | 'typescript' | 'tsx' | 'css' | 'python';

export interface OutlineEntry {
  label: string;
  startLine: number;
  endLine: number;
  children?: OutlineEntry[];
}

export interface OutlineOptions {
  grammarsDir?: string;
  maxEntries?: number;
  maxBytes?: number;
}

const DEFAULT_MAX_OUTLINE_ENTRIES = 220;
const DEFAULT_MAX_OUTLINE_BYTES = 12 * 1024;

const GRAMMAR_FILENAMES: Record<OutlineGrammarName, string> = {
  html: 'tree-sitter-html.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  css: 'tree-sitter-css.wasm',
  python: 'tree-sitter-python.wasm',
};

const GRAMMAR_PACKAGES: Record<OutlineGrammarName, string> = {
  html: 'tree-sitter-html/tree-sitter-html.wasm',
  javascript: 'tree-sitter-javascript/tree-sitter-javascript.wasm',
  typescript: 'tree-sitter-typescript/tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-typescript/tree-sitter-tsx.wasm',
  css: 'tree-sitter-css/tree-sitter-css.wasm',
  python: 'tree-sitter-python/tree-sitter-python.wasm',
};

const HTML_LANDMARK_TAGS = new Set([
  'head',
  'body',
  'header',
  'nav',
  'main',
  'section',
  'article',
  'aside',
  'footer',
  'form',
  'dialog',
  'template',
  'table',
  'svg',
  'canvas',
  'h1',
  'h2',
  'h3',
]);

let parserInitPromise: Promise<boolean> | undefined;
let parserInitializedFrom: string | undefined;
const languageCache = new Map<string, Promise<Language | null>>();

function fileReadable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectOutlineLanguage(filePath: string): OutlineGrammarName | 'markdown' | 'generic' {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
    case '.htm':
    case '.xhtml':
      return 'html';
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.jsx':
      return 'javascript';
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.tsx':
      return 'tsx';
    case '.css':
      return 'css';
    case '.py':
    case '.pyw':
      return 'python';
    case '.md':
    case '.mdx':
      return 'markdown';
    default:
      return 'generic';
  }
}

function resolveDefaultCoreWasm(explicitDir?: string): string | undefined {
  if (explicitDir) {
    const candidate = join(explicitDir, 'web-tree-sitter.wasm');
    return fileReadable(candidate) ? candidate : undefined;
  }
  const sibling = fileURLToPath(new URL('./grunt-pi-grammars/web-tree-sitter.wasm', import.meta.url));
  if (fileReadable(sibling)) return sibling;
  const distSibling = fileURLToPath(new URL('../../dist/local/grunt-pi-grammars/web-tree-sitter.wasm', import.meta.url));
  if (fileReadable(distSibling)) return distSibling;
  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve('web-tree-sitter/web-tree-sitter.wasm');
    if (fileReadable(resolved)) return resolved;
  } catch {
    // Fall back to zero-dependency structural parser.
  }
  return undefined;
}

function resolveGrammarWasm(name: OutlineGrammarName, explicitDir?: string): string | undefined {
  const filename = GRAMMAR_FILENAMES[name];
  if (explicitDir) {
    const candidate = join(explicitDir, filename);
    return fileReadable(candidate) ? candidate : undefined;
  }
  const sibling = fileURLToPath(new URL(`./grunt-pi-grammars/${filename}`, import.meta.url));
  if (fileReadable(sibling)) return sibling;
  const distSibling = fileURLToPath(new URL(`../../dist/local/grunt-pi-grammars/${filename}`, import.meta.url));
  if (fileReadable(distSibling)) return distSibling;
  try {
    const req = createRequire(import.meta.url);
    const resolved = req.resolve(GRAMMAR_PACKAGES[name]);
    if (fileReadable(resolved)) return resolved;
  } catch {
    // Fall back to zero-dependency structural parser.
  }
  return undefined;
}

async function ensureParserReady(explicitDir?: string): Promise<boolean> {
  const coreWasmPath = resolveDefaultCoreWasm(explicitDir);
  if (!coreWasmPath) return false;
  if (!parserInitPromise) {
    parserInitializedFrom = coreWasmPath;
    parserInitPromise = Parser.init({
      locateFile: () => parserInitializedFrom ?? coreWasmPath,
    }).then(() => true).catch(() => {
      parserInitPromise = undefined;
      return false;
    });
  }
  return parserInitPromise;
}

async function loadGrammar(name: OutlineGrammarName, explicitDir?: string): Promise<Language | null> {
  const ready = await ensureParserReady(explicitDir);
  if (!ready) return null;
  const wasmPath = resolveGrammarWasm(name, explicitDir);
  if (!wasmPath) return null;
  const cached = languageCache.get(wasmPath);
  if (cached) return cached;
  const promise = Language.load(wasmPath).catch(() => null);
  languageCache.set(wasmPath, promise);
  return promise;
}

function collapseHeader(text: string, maxChars = 110): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, maxChars - 3).trimEnd()}...`;
}

function nodeFirstLineHeader(node: SyntaxNode, maxChars = 110): string {
  const raw = node.text;
  const braceIdx = raw.indexOf('{');
  const newlineIdx = raw.indexOf('\n');
  let cut = raw.length;
  if (newlineIdx !== -1) cut = Math.min(cut, newlineIdx);
  if (braceIdx !== -1 && braceIdx < cut) cut = braceIdx;
  const slice = raw.slice(0, cut).trim();
  if (slice) return collapseHeader(slice, maxChars);
  return collapseHeader(raw.split('\n')[0] ?? node.type, maxChars);
}

function extractJsTsClassChildren(classNode: SyntaxNode, lineOffset: number): OutlineEntry[] {
  const body = classNode.namedChildren.find(child => child.type === 'class_body');
  if (!body) return [];
  const children: OutlineEntry[] = [];
  for (const member of body.namedChildren) {
    if (member.type === 'method_definition' || member.type === 'abstract_method_signature' || member.type === 'method_signature') {
      children.push({
        label: nodeFirstLineHeader(member),
        startLine: member.startPosition.row + 1 + lineOffset,
        endLine: member.endPosition.row + 1 + lineOffset,
      });
    } else if (member.type === 'public_field_definition' || member.type === 'field_definition') {
      const hasFn = member.namedChildren.some(c => c.type === 'arrow_function' || c.type === 'function_expression');
      if (hasFn || member.endPosition.row - member.startPosition.row >= 3) {
        children.push({
          label: nodeFirstLineHeader(member),
          startLine: member.startPosition.row + 1 + lineOffset,
          endLine: member.endPosition.row + 1 + lineOffset,
        });
      }
    }
  }
  return children;
}

function extractJsTsStatement(node: SyntaxNode, lineOffset: number, exportPrefix = ''): OutlineEntry | null {
  const startLine = node.startPosition.row + 1 + lineOffset;
  const endLine = node.endPosition.row + 1 + lineOffset;
  const prefix = exportPrefix ? `${exportPrefix} ` : '';

  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration':
    case 'function_signature':
      return { label: `${prefix}${nodeFirstLineHeader(node)}`, startLine, endLine };
    case 'class_declaration':
    case 'abstract_class_declaration':
      return {
        label: `${prefix}${nodeFirstLineHeader(node)}`,
        startLine,
        endLine,
        children: extractJsTsClassChildren(node, lineOffset),
      };
    case 'interface_declaration':
    case 'type_alias_declaration':
    case 'enum_declaration':
    case 'internal_module':
    case 'module':
      return { label: `${prefix}${nodeFirstLineHeader(node)}`, startLine, endLine };
    case 'lexical_declaration':
    case 'variable_declaration': {
      const hasInteresting = exportPrefix !== '' || node.namedChildren.some(decl =>
        decl.type === 'variable_declarator' && (
          decl.endPosition.row - decl.startPosition.row >= 3 ||
          decl.namedChildren.some(v => v.type === 'arrow_function' || v.type === 'function_expression' || v.type === 'class')
        )
      );
      if (!hasInteresting) return null;
      return { label: `${prefix}${nodeFirstLineHeader(node)}`, startLine, endLine };
    }
    case 'expression_statement': {
      if (endLine - startLine < 3 && !exportPrefix) return null;
      const firstLine = collapseHeader(node.text.split('\n')[0] ?? '');
      if (!firstLine) return null;
      return { label: `${prefix}${firstLine}`, startLine, endLine };
    }
    default:
      return null;
  }
}

function extractJsTsEntries(root: SyntaxNode, lineOffset = 0): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let importStart: number | null = null;
  let importEnd: number | null = null;
  let importCount = 0;

  const flushImports = () => {
    if (importStart !== null && importEnd !== null) {
      entries.push({
        label: importCount === 1 ? 'import' : `imports (${importCount})`,
        startLine: importStart,
        endLine: importEnd,
      });
      importStart = null;
      importEnd = null;
      importCount = 0;
    }
  };

  for (const child of root.namedChildren) {
    if (child.type === 'import_statement') {
      const startLine = child.startPosition.row + 1 + lineOffset;
      const endLine = child.endPosition.row + 1 + lineOffset;
      importStart ??= startLine;
      importEnd = endLine;
      importCount++;
      continue;
    }
    flushImports();

    if (child.type === 'export_statement') {
      const startLine = child.startPosition.row + 1 + lineOffset;
      const endLine = child.endPosition.row + 1 + lineOffset;
      const isDefault = child.text.trimStart().startsWith('export default');
      const expPrefix = isDefault ? 'export default' : 'export';
      const inner = child.namedChildren.find(c =>
        c.type !== 'decorator' && c.type !== 'comment' && c.type !== 'export_clause'
      );
      const entry = inner ? extractJsTsStatement(inner, lineOffset, expPrefix) : null;
      if (entry) {
        entries.push({ ...entry, startLine, endLine });
      } else {
        entries.push({ label: nodeFirstLineHeader(child), startLine, endLine });
      }
      continue;
    }

    const entry = extractJsTsStatement(child, lineOffset);
    if (entry) entries.push(entry);
  }
  flushImports();
  return entries;
}

function extractCssEntries(root: SyntaxNode, lineOffset = 0): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  for (const child of root.namedChildren) {
    const startLine = child.startPosition.row + 1 + lineOffset;
    const endLine = child.endPosition.row + 1 + lineOffset;
    if (child.type === 'rule_set') {
      const selectors = child.namedChildren.find(c => c.type === 'selectors');
      const label = collapseHeader(selectors?.text ?? nodeFirstLineHeader(child));
      entries.push({ label, startLine, endLine });
    } else if (
      child.type === 'media_statement' ||
      child.type === 'supports_statement' ||
      child.type === 'layer_statement' ||
      child.type === 'keyframes_statement' ||
      child.type === 'import_statement' ||
      child.type === 'at_rule'
    ) {
      const block = child.namedChildren.find(c => c.type === 'block' || c.type === 'keyframe_block_list');
      const nested = block ? extractCssEntries(block, lineOffset) : [];
      entries.push({
        label: nodeFirstLineHeader(child),
        startLine,
        endLine,
        ...(nested.length > 0 ? { children: nested } : {}),
      });
    }
  }
  return entries;
}

function extractPythonEntries(root: SyntaxNode, lineOffset = 0): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let importStart: number | null = null;
  let importEnd: number | null = null;
  let importCount = 0;

  const flushImports = () => {
    if (importStart !== null && importEnd !== null) {
      entries.push({
        label: importCount === 1 ? 'import' : `imports (${importCount})`,
        startLine: importStart,
        endLine: importEnd,
      });
      importStart = null;
      importEnd = null;
      importCount = 0;
    }
  };

  for (const child of root.namedChildren) {
    if (child.type === 'import_statement' || child.type === 'import_from_statement') {
      const startLine = child.startPosition.row + 1 + lineOffset;
      const endLine = child.endPosition.row + 1 + lineOffset;
      importStart ??= startLine;
      importEnd = endLine;
      importCount++;
      continue;
    }
    flushImports();

    const startLine = child.startPosition.row + 1 + lineOffset;
    const endLine = child.endPosition.row + 1 + lineOffset;
    const target = child.type === 'decorated_definition'
      ? child.namedChildren.find(c => c.type === 'class_definition' || c.type === 'function_definition')
      : child;
    if (!target) continue;

    if (target.type === 'function_definition') {
      entries.push({ label: nodeFirstLineHeader(target), startLine, endLine });
    } else if (target.type === 'class_definition') {
      const suite = target.namedChildren.find(c => c.type === 'block');
      const methods: OutlineEntry[] = [];
      if (suite) {
        for (const stmt of suite.namedChildren) {
          const mTarget = stmt.type === 'decorated_definition'
            ? stmt.namedChildren.find(c => c.type === 'function_definition' || c.type === 'class_definition')
            : stmt;
          if (mTarget && (mTarget.type === 'function_definition' || mTarget.type === 'class_definition')) {
            methods.push({
              label: nodeFirstLineHeader(mTarget),
              startLine: stmt.startPosition.row + 1 + lineOffset,
              endLine: stmt.endPosition.row + 1 + lineOffset,
            });
          }
        }
      }
      entries.push({
        label: nodeFirstLineHeader(target),
        startLine,
        endLine,
        ...(methods.length > 0 ? { children: methods } : {}),
      });
    }
  }
  flushImports();
  return entries;
}

function parseStartTagInfo(elementNode: SyntaxNode): { tagName: string; attrs: Record<string, string> } {
  const startTag = elementNode.namedChildren.find(c => c.type === 'start_tag' || c.type === 'self_closing_tag');
  const tagNameNode = startTag?.namedChildren.find(c => c.type === 'tag_name');
  const tagName = (tagNameNode?.text ?? elementNode.type).toLowerCase();
  const attrs: Record<string, string> = {};
  if (startTag) {
    for (const attr of startTag.namedChildren) {
      if (attr.type !== 'attribute') continue;
      const nameNode = attr.namedChildren.find(c => c.type === 'attribute_name');
      const valNode = attr.namedChildren.find(c => c.type === 'quoted_attribute_value' || c.type === 'attribute_value');
      if (!nameNode) continue;
      let val = valNode?.text ?? '';
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      attrs[nameNode.text.toLowerCase()] = val;
    }
  }
  return { tagName, attrs };
}

function formatHtmlTagLabel(tagName: string, attrs: Record<string, string>): string {
  const parts: string[] = [`<${tagName}`];
  if (attrs['id']) parts.push(`#${attrs['id']}`);
  if (attrs['class']) {
    const firstClasses = attrs['class'].trim().split(/\s+/).slice(0, 2).join('.');
    if (firstClasses) parts.push(`.${firstClasses}`);
  }
  if (tagName === 'script' && attrs['type']) parts.push(` type="${attrs['type']}"`);
  if (tagName === 'script' && attrs['src']) parts.push(` src="${attrs['src']}"`);
  parts.push('>');
  return parts.join('');
}

function isJavaScriptScriptType(typeAttr: string | undefined): boolean {
  if (!typeAttr) return true;
  const normalized = typeAttr.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  return normalized === '' ||
    normalized === 'module' ||
    normalized === 'text/javascript' ||
    normalized === 'application/javascript' ||
    normalized === 'text/ecmascript' ||
    normalized === 'application/ecmascript';
}

async function subParseBlock(
  grammar: OutlineGrammarName,
  text: string,
  lineOffset: number,
  explicitDir?: string
): Promise<OutlineEntry[]> {
  if (!text.trim()) return [];
  const lang = await loadGrammar(grammar, explicitDir);
  if (lang) {
    const parser = new Parser();
    try {
      parser.setLanguage(lang);
      const tree = parser.parse(text);
      try {
        if (tree) {
          if (grammar === 'css') return extractCssEntries(tree.rootNode, lineOffset);
          return extractJsTsEntries(tree.rootNode, lineOffset);
        }
      } finally {
        tree?.delete();
      }
    } catch {
      // Fall back to deterministic JS parser below.
    } finally {
      parser.delete();
    }
  }
  return grammar === 'css'
    ? extractCssFallback(text, lineOffset)
    : extractBraceLanguageFallback(text, lineOffset);
}

async function extractHtmlEntries(root: SyntaxNode, explicitDir?: string): Promise<OutlineEntry[]> {
  const walk = async (node: SyntaxNode, depth: number): Promise<OutlineEntry[]> => {
    const out: OutlineEntry[] = [];
    for (const child of node.namedChildren) {
      const startLine = child.startPosition.row + 1;
      const endLine = child.endPosition.row + 1;

      if (child.type === 'style_element') {
        const { tagName, attrs } = parseStartTagInfo(child);
        const rawText = child.namedChildren.find(c => c.type === 'raw_text');
        const subEntries = rawText
          ? await subParseBlock('css', rawText.text, rawText.startPosition.row, explicitDir)
          : [];
        out.push({
          label: formatHtmlTagLabel(tagName, attrs),
          startLine,
          endLine,
          ...(subEntries.length > 0 ? { children: subEntries } : {}),
        });
        continue;
      }

      if (child.type === 'script_element') {
        const { tagName, attrs } = parseStartTagInfo(child);
        const rawText = child.namedChildren.find(c => c.type === 'raw_text');
        const subEntries = rawText && isJavaScriptScriptType(attrs['type'])
          ? await subParseBlock('javascript', rawText.text, rawText.startPosition.row, explicitDir)
          : [];
        out.push({
          label: formatHtmlTagLabel(tagName, attrs),
          startLine,
          endLine,
          ...(subEntries.length > 0 ? { children: subEntries } : {}),
        });
        continue;
      }

      if (child.type !== 'element') continue;
      const { tagName, attrs } = parseStartTagInfo(child);
      if (tagName === 'html') {
        const inner = await walk(child, depth);
        out.push(...inner);
        continue;
      }

      if (depth >= 4) {
        // Past presentation depth, continue scanning for embedded <script> and <style> blocks.
        out.push(...await walk(child, depth));
        continue;
      }

      const childEntries = await walk(child, depth + 1);
      const lineSpan = endLine - startLine + 1;
      const isSignificant = HTML_LANDMARK_TAGS.has(tagName) ||
        Boolean(attrs['id']) ||
        lineSpan >= 10 ||
        childEntries.length > 0;
      if (!isSignificant) continue;

      out.push({
        label: formatHtmlTagLabel(tagName, attrs),
        startLine,
        endLine,
        ...(childEntries.length > 0 ? { children: childEntries } : {}),
      });
    }
    return out;
  };
  return walk(root, 0);
}

// --- Zero-dependency deterministic fallback parsers ---

function extractCssFallback(content: string, lineOffset = 0): OutlineEntry[] {
  const lines = content.split('\n');
  const entries: OutlineEntry[] = [];
  const stack: Array<{ label: string; startLine: number; depth: number; children: OutlineEntry[] }> = [];
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    const lineNum = i + 1 + lineOffset;
    if (!trimmed || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('//')) {
      continue;
    }

    const openBraces = (raw.match(/\{/g) ?? []).length;
    const closeBraces = (raw.match(/\}/g) ?? []).length;

    if (openBraces > 0 && raw.includes('{')) {
      const header = collapseHeader(raw.slice(0, raw.indexOf('{')));
      if (header && (braceDepth === 0 || (stack.at(-1)?.label.startsWith('@') ?? false))) {
        stack.push({ label: header, startLine: lineNum, depth: braceDepth, children: [] });
      }
    }

    braceDepth = Math.max(0, braceDepth + openBraces - closeBraces);
    while (stack.length > 0 && braceDepth <= stack.at(-1)!.depth) {
      const completed = stack.pop()!;
      const entry: OutlineEntry = {
        label: completed.label,
        startLine: completed.startLine,
        endLine: lineNum,
        ...(completed.children.length > 0 ? { children: completed.children } : {}),
      };
      if (stack.length > 0) {
        stack.at(-1)!.children.push(entry);
      } else {
        entries.push(entry);
      }
    }
  }
  return entries;
}

const BRACE_DECL_RE = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var|fn|pub\s+(?:async\s+)?(?:fn|struct|enum|trait|impl|mod)|struct|impl|func|def|module|namespace)\b/;

function extractBraceLanguageFallback(content: string, lineOffset = 0): OutlineEntry[] {
  const lines = content.split('\n');
  const entries: OutlineEntry[] = [];
  const stack: Array<{ label: string; startLine: number; depth: number; children: OutlineEntry[] }> = [];
  let braceDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    const lineNum = i + 1 + lineOffset;
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      continue;
    }

    const openBraces = (raw.match(/\{/g) ?? []).length;
    const closeBraces = (raw.match(/\}/g) ?? []).length;

    if (BRACE_DECL_RE.test(trimmed)) {
      const isArrowOrBlock = openBraces > closeBraces || raw.includes('{');
      if (isArrowOrBlock && (braceDepth === 0 || stack.length === 1)) {
        const header = collapseHeader(trimmed.replace(/\{.*$/, ''));
        stack.push({ label: header, startLine: lineNum, depth: braceDepth, children: [] });
      } else if (!raw.includes('{') && braceDepth === 0 && /^(?:export\s+)?(?:type|interface)\b/.test(trimmed)) {
        entries.push({ label: collapseHeader(trimmed), startLine: lineNum, endLine: lineNum });
      }
    } else if (
      braceDepth === 1 &&
      stack.length === 1 &&
      openBraces > closeBraces &&
      /^(?:(?:public|private|protected|static|readonly|async|override)\s+)*(?:get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\(/.test(trimmed) &&
      !/^(?:if|for|while|switch|catch|return|throw)\b/.test(trimmed)
    ) {
      const header = collapseHeader(trimmed.replace(/\{.*$/, ''));
      stack.push({ label: header, startLine: lineNum, depth: braceDepth, children: [] });
    }

    braceDepth = Math.max(0, braceDepth + openBraces - closeBraces);
    while (stack.length > 0 && braceDepth <= stack.at(-1)!.depth) {
      const completed = stack.pop()!;
      const entry: OutlineEntry = {
        label: completed.label,
        startLine: completed.startLine,
        endLine: lineNum,
        ...(completed.children.length > 0 ? { children: completed.children } : {}),
      };
      if (stack.length > 0) {
        stack.at(-1)!.children.push(entry);
      } else {
        entries.push(entry);
      }
    }
  }
  while (stack.length > 0) {
    const rem = stack.pop()!;
    const entry: OutlineEntry = {
      label: rem.label,
      startLine: rem.startLine,
      endLine: lines.length + lineOffset,
      ...(rem.children.length > 0 ? { children: rem.children } : {}),
    };
    if (stack.length > 0) stack.at(-1)!.children.push(entry);
    else entries.push(entry);
  }
  return entries;
}

function extractPythonFallback(content: string, lineOffset = 0): OutlineEntry[] {
  const lines = content.split('\n');
  const entries: OutlineEntry[] = [];
  const stack: Array<{ label: string; startLine: number; indent: number; children: OutlineEntry[] }> = [];

  const closeDeeperThan = (indent: number, endLine: number) => {
    while (stack.length > 0 && stack.at(-1)!.indent >= indent) {
      const completed = stack.pop()!;
      const entry: OutlineEntry = {
        label: completed.label,
        startLine: completed.startLine,
        endLine,
        ...(completed.children.length > 0 ? { children: completed.children } : {}),
      };
      if (stack.length > 0) stack.at(-1)!.children.push(entry);
      else entries.push(entry);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    closeDeeperThan(indent, i + lineOffset);

    if (/^(?:async\s+)?def\s+|^class\s+/.test(trimmed)) {
      stack.push({
        label: collapseHeader(trimmed.replace(/:$/, '')),
        startLine: i + 1 + lineOffset,
        indent,
        children: [],
      });
    }
  }
  closeDeeperThan(-1, lines.length + lineOffset);
  return entries;
}

function extractMarkdownFallback(content: string): OutlineEntry[] {
  const lines = content.split('\n');
  const headings: Array<{ level: number; label: string; startLine: number }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (match) {
      headings.push({
        level: match[1]!.length,
        label: collapseHeader(`${match[1]} ${match[2]}`),
        startLine: i + 1,
      });
    }
  }

  return headings.map((heading, idx) => {
    let endLine = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
      if (headings[j]!.level <= heading.level) {
        endLine = headings[j]!.startLine - 1;
        break;
      }
    }
    return { label: heading.label, startLine: heading.startLine, endLine: Math.max(heading.startLine, endLine) };
  });
}

async function extractHtmlFallback(content: string, explicitDir?: string): Promise<OutlineEntry[]> {
  const entries: OutlineEntry[] = [];
  const blockRe = /<(style|script)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
  const lineAt = (index: number) => content.slice(0, index).split('\n').length;

  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(content)) !== null) {
    const tag = match[1]!.toLowerCase();
    const attrStr = match[2] ?? '';
    const body = match[3] ?? '';
    const startLine = lineAt(match.index);
    const endLine = lineAt(match.index + match[0].length);
    const bodyStartIndex = match.index + match[0].indexOf('>') + 1;
    const bodyStartLine0 = lineAt(bodyStartIndex) - 1;

    const typeMatch = attrStr.match(/\btype\s*=\s*["']([^"']+)["']/i);
    const srcMatch = attrStr.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    const attrs: Record<string, string> = {};
    if (typeMatch?.[1]) attrs['type'] = typeMatch[1];
    if (srcMatch?.[1]) attrs['src'] = srcMatch[1];

    let children: OutlineEntry[] = [];
    if (tag === 'style' && body.trim()) {
      children = await subParseBlock('css', body, bodyStartLine0, explicitDir);
    } else if (tag === 'script' && body.trim() && isJavaScriptScriptType(attrs['type'])) {
      children = await subParseBlock('javascript', body, bodyStartLine0, explicitDir);
    }
    entries.push({
      label: formatHtmlTagLabel(tag, attrs),
      startLine,
      endLine,
      ...(children.length > 0 ? { children } : {}),
    });
  }

  // Also add top-level landmarks (<head>, <body>, <header>, <nav>, <main>, <section>, <footer>, id=...)
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const tagMatch = line.match(/<(head|body|header|nav|main|section|article|aside|footer)\b([^>]*)>/i);
    if (tagMatch) {
      const tag = tagMatch[1]!.toLowerCase();
      const idMatch = tagMatch[2]?.match(/\bid\s*=\s*["']([^"']+)["']/i);
      const label = idMatch?.[1] ? `<${tag}#${idMatch[1]}>` : `<${tag}>`;
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      let endLine = i + 1;
      for (let j = i; j < lines.length; j++) {
        if (closeRe.test(lines[j] ?? '')) {
          endLine = j + 1;
          break;
        }
      }
      if (!entries.some(e => e.startLine === i + 1)) {
        entries.push({ label, startLine: i + 1, endLine });
      }
    }
  }
  entries.sort((a, b) => a.startLine - b.startLine);
  return entries;
}

function extractLineChunkFallback(totalLines: number, chunkSize = 100): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  for (let start = 1; start <= totalLines; start += chunkSize) {
    const end = Math.min(totalLines, start + chunkSize - 1);
    entries.push({ label: `lines ${start}-${end}`, startLine: start, endLine: end });
  }
  return entries;
}

function formatEntries(
  entries: OutlineEntry[],
  maxEntries: number,
  maxBytes: number
): { lines: string[]; omitted: number } {
  const flat: string[] = [];
  const walk = (list: OutlineEntry[], depth: number) => {
    const indent = '  '.repeat(depth);
    for (const entry of list) {
      const range = entry.startLine === entry.endLine
        ? `[L${entry.startLine}]`
        : `[L${entry.startLine}-L${entry.endLine}]`;
      flat.push(`${indent}${entry.label} ${range}`);
      if (entry.children?.length) walk(entry.children, depth + 1);
    }
  };
  walk(entries, 0);

  const lines: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < flat.length && lines.length < maxEntries; i++) {
    const line = flat[i]!;
    const bytes = Buffer.byteLength(line, 'utf8') + 1;
    if (lines.length > 0 && usedBytes + bytes > maxBytes) {
      return { lines, omitted: flat.length - i };
    }
    lines.push(line);
    usedBytes += bytes;
  }
  return { lines, omitted: Math.max(0, flat.length - lines.length) };
}

export async function generateOutlineEntries(
  filePath: string,
  content: string,
  options: OutlineOptions = {}
): Promise<OutlineEntry[]> {
  const kind = detectOutlineLanguage(filePath);
  const explicitDir = options.grammarsDir;

  if (kind !== 'markdown' && kind !== 'generic') {
    const lang = await loadGrammar(kind, explicitDir);
    if (lang) {
      const parser = new Parser();
      try {
        parser.setLanguage(lang);
        const tree = parser.parse(content);
        if (tree) {
          try {
            if (kind === 'html') return await extractHtmlEntries(tree.rootNode, explicitDir);
            if (kind === 'css') return extractCssEntries(tree.rootNode);
            if (kind === 'python') return extractPythonEntries(tree.rootNode);
            return extractJsTsEntries(tree.rootNode);
          } finally {
            tree.delete();
          }
        }
      } catch {
        // Fall through to zero-dependency fallback.
      } finally {
        parser.delete();
      }
    }
  }

  if (kind === 'html') return extractHtmlFallback(content, explicitDir);
  if (kind === 'css') return extractCssFallback(content);
  if (kind === 'python') return extractPythonFallback(content);
  if (kind === 'markdown') return extractMarkdownFallback(content);
  const braceEntries = extractBraceLanguageFallback(content);
  if (braceEntries.length > 0) return braceEntries;
  const totalLines = content.length === 0 ? 0 : content.split('\n').length;
  return extractLineChunkFallback(totalLines);
}

export async function generateOutline(
  filePath: string,
  content: string,
  options: OutlineOptions & { totalLines?: number } = {}
): Promise<string> {
  const totalLines = options.totalLines ?? (content.length === 0 ? 0 : content.split('\n').length);
  const entries = await generateOutlineEntries(filePath, content, options);
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_OUTLINE_ENTRIES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_OUTLINE_BYTES;
  const { lines, omitted } = formatEntries(
    entries.length > 0 ? entries : extractLineChunkFallback(totalLines),
    maxEntries,
    maxBytes
  );
  const header = `[Outline of ${filePath} (${totalLines} lines) — showing structure instead of full dump. Use read({ path: ${JSON.stringify(filePath)}, offset: <start>, limit: <count> }) to inspect lines, or full: true for the entire file.]`;
  const parts = [header, ...lines];
  if (omitted > 0) {
    parts.push(`[... ${omitted} more outline entries omitted; use read({ path: ${JSON.stringify(filePath)}, offset, limit }) to inspect specific sections.]`);
  }
  return parts.join('\n');
}
