import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { NativeToolEndpoint } from './mcp-tool-proxy.js';

// Freebuff ships as a Bun-compiled binary. Grunt reads the JavaScript bundle
// out of the binary the app installed, changes only where local tools run,
// and starts that bundle with the same binary acting as Bun (BUN_BE_BUN=1).
// Every other part of the app (agent, requests, device key, login) is stock.
export const FREEBUFF_CLIENT_VERSION = '0.2.38';
export const FREEBUFF_BINARY = '.config/manicode/freebuff';
const BUNDLE_DIR = '.grunt-freebuff-client';
const BUNFS_ROOT = '/$bunfs/root/';
const TRAILER = Buffer.from('\n---- Bun! ----\n');
const MODULE_RECORD_BYTES = 52;
const MAX_BRIDGE_BYTES = 16 * 1024 * 1024;

// The local tools Freebuff runs itself. These reach the client; the rest
// (end_turn, web and agent tools) keep the app's own handling.
export const FREEBUFF_LOCAL_TOOLS = ['write_file', 'str_replace', 'apply_patch', 'run_terminal_command', 'code_search', 'glob', 'list_directory'] as const;

export interface BunModule { name: string; contents: Buffer }

// Reads the module graph a `bun build --compile` executable appends before its
// trailer: the payload, a 32-byte offsets record, then "\n---- Bun! ----\n".
export function bunStandaloneModules(binary: Buffer): { entry: number; modules: BunModule[] } {
  const at = binary.lastIndexOf(TRAILER);
  if (at < 32) throw new Error('Not a Bun standalone executable');
  const byteCount = Number(binary.readBigUInt64LE(at - 32));
  const modulesOffset = binary.readUInt32LE(at - 24);
  const modulesLength = binary.readUInt32LE(at - 20);
  const entry = binary.readUInt32LE(at - 16);
  const start = at - 32 - byteCount;
  if (start < 0 || modulesLength % MODULE_RECORD_BYTES || modulesOffset + modulesLength > byteCount) {
    throw new Error('Unsupported Bun standalone layout');
  }
  const payload = binary.subarray(start, start + byteCount);
  const slice = (offset: number, length: number) => {
    if (offset + length > payload.length) throw new Error('Unsupported Bun standalone layout');
    return payload.subarray(offset, offset + length);
  };
  const modules: BunModule[] = [];
  for (let record = modulesOffset; record < modulesOffset + modulesLength; record += MODULE_RECORD_BYTES) {
    const name = slice(payload.readUInt32LE(record), payload.readUInt32LE(record + 4)).toString('utf8');
    if (!name.startsWith(BUNFS_ROOT) || !/^[\w.-]+$/.test(name.slice(BUNFS_ROOT.length))) throw new Error('Unsupported Bun module name');
    modules.push({ name, contents: Buffer.from(slice(payload.readUInt32LE(record + 8), payload.readUInt32LE(record + 12))) });
  }
  if (entry >= modules.length) throw new Error('Unsupported Bun standalone layout');
  return { entry, modules };
}

// Each anchor must occur exactly once in the pinned bundle. A different build
// fails closed instead of being patched in the wrong place.
const PATCHES: readonly { anchor: string; replacement: string }[] = [
  {
    // requestToolCall hands the local tools to Grunt through the SDK's own
    // per-tool override hook; the app keeps its own overrides (ask_user).
    anchor: 'mcpConfig:N$},overrides:G??{},',
    replacement: 'mcpConfig:N$},overrides:globalThis.__gruntFreebuffBridge?{...G,...globalThis.__gruntFreebuffBridge.tools}:G??{},',
  },
  {
    // read_files reaches the client through the same reader, so the app's
    // ignore rules for secret files still apply.
    anchor: 'let kL=(O$)=>X5A({filePaths:O$,fileWindows:h$,override:G?.read_files,',
    replacement: 'let kL=(O$)=>X5A({filePaths:O$,fileWindows:h$,override:globalThis.__gruntFreebuffBridge?.readFiles??G?.read_files,',
  },
  {
    // The app's project fence resolves paths in its own (empty) folder; the
    // client applies its own rules to its project.
    anchor: 'if(!iA||G?.read_files)return kL(rA);',
    replacement: 'if(!iA||G?.read_files||globalThis.__gruntFreebuffBridge)return kL(rA);',
  },
];

// Runs before the bundle body. It reads the bridge address once, removes it
// and BUN_BE_BUN from the environment so the app's child processes never see
// them, and exposes the bridge to the patched call sites.
export const FREEBUFF_PRELUDE = `;(()=>{const e=process.env,u=e.GRUNT_FREEBUFF_BRIDGE_URL,k=e.GRUNT_FREEBUFF_BRIDGE_TOKEN;delete e.GRUNT_FREEBUFF_BRIDGE_URL;delete e.GRUNT_FREEBUFF_BRIDGE_TOKEN;delete e.BUN_BE_BUN;if(!u||!k)return;`
  + `const c=async(b)=>{const r=await fetch(u,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+k},body:JSON.stringify(b),timeout:false});let j;try{j=await r.json()}catch{j={}}if(!r.ok)throw new Error(typeof j.error==="string"?j.error:"Tool call failed");return j.result};`
  + `const t=(n)=>(input,o)=>c({kind:"tool",toolName:n,input,toolCallId:o&&o.toolCallId});`
  + `globalThis.__gruntFreebuffBridge=Object.freeze({tools:Object.freeze({${FREEBUFF_LOCAL_TOOLS.map(name => `${name}:t(${JSON.stringify(name)})`).join(',')}}),`
  + `readFiles:(r)=>c({kind:"files",filePaths:r.filePaths,fileWindows:r.fileWindows})})})();\n`;

export function patchFreebuffBundle(source: string, assets: Map<string, string>): string {
  if (!source.includes(`CODEBUFF_CLI_VERSION:"${FREEBUFF_CLIENT_VERSION}"`)) {
    throw new Error(`Freebuff ${FREEBUFF_CLIENT_VERSION} is required for client tool calls`);
  }
  let patched = source;
  for (const { anchor, replacement } of PATCHES) {
    const first = patched.indexOf(anchor);
    if (first < 0 || patched.indexOf(anchor, first + 1) >= 0) throw new Error('Freebuff bundle does not match the tool-call patch');
    patched = patched.slice(0, first) + replacement + patched.slice(first + anchor.length);
  }
  // Embedded files load from the extracted copies instead of Bun's virtual folder.
  for (const [name, path] of assets) patched = patched.split(JSON.stringify(name)).join(JSON.stringify(path));
  const header = /^(#![^\n]*\n)?(\/\/ @bun[^\n]*\n)/.exec(patched);
  if (!header) throw new Error('Freebuff bundle does not match the tool-call patch');
  return header[0] + FREEBUFF_PRELUDE + patched.slice(header[0].length);
}

export interface PreparedFreebuffClient { bundle: string }

// Extracts and patches the installed binary once per binary build. Files are
// written under the app package folder, which the sandbox mounts read-only.
export async function prepareFreebuffClient(options: { home: string; pkg: string; visiblePkg: string }): Promise<PreparedFreebuffClient> {
  const binaryPath = join(options.home, FREEBUFF_BINARY);
  const binary = await readFile(binaryPath).catch(() => { throw new Error('The Freebuff app binary is not installed'); });
  const key = createHash('sha256').update(binary).digest('hex').slice(0, 32);
  const hostDir = join(options.pkg, BUNDLE_DIR, key);
  const visibleDir = posix.join(options.visiblePkg, BUNDLE_DIR, key);
  const bundle = posix.join(visibleDir, 'freebuff.js');
  if (await stat(join(hostDir, '.complete')).then(s => s.isFile(), () => false)) return { bundle };
  const { entry, modules } = bunStandaloneModules(binary);
  const assets = new Map<string, string>();
  for (const [index, module] of modules.entries()) {
    if (index !== entry) assets.set(module.name, posix.join(visibleDir, module.name.slice(BUNFS_ROOT.length)));
  }
  const source = patchFreebuffBundle(modules[entry]!.contents.toString('utf8'), assets);
  await rm(join(options.pkg, BUNDLE_DIR), { recursive: true, force: true });
  const staging = `${hostDir}.tmp-${randomBytes(4).toString('hex')}`;
  await mkdir(staging, { recursive: true, mode: 0o700 });
  for (const [index, module] of modules.entries()) {
    if (index === entry) continue;
    const file = join(staging, module.name.slice(BUNFS_ROOT.length));
    await writeFile(file, module.contents, { mode: 0o600 });
    // Freebuff runs its bundled ripgrep and loads its native terminal library from these files.
    if (module.contents.length >= 4 && [0x464c457f, 0xfeedfacf].includes(module.contents.readUInt32LE(0))) {
      await chmod(file, 0o700);
    }
  }
  await writeFile(join(staging, 'freebuff.js'), source, { mode: 0o600 });
  await writeFile(join(staging, '.complete'), '', { mode: 0o600 });
  await rename(staging, hostDir);
  return { bundle };
}

// ---- Tool mapping -------------------------------------------------------

type ClientTool = NativeToolEndpoint['tools'][number];
type Schema = Record<string, unknown>;
type Part = { type: 'json'; value: Record<string, unknown> };
type ClientCall = { name: string; args: Record<string, unknown> };
export interface FreebuffToolPlan { calls: ClientCall[]; finish(results: string[]): unknown }

const record = (value: unknown): Schema => value && typeof value === 'object' && !Array.isArray(value) ? value as Schema : {};
const props = (schema: Schema): Schema => record(schema.properties);
const requiredOf = (schema: Schema) => new Set(Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : []);
const typeOf = (schema: unknown) => record(schema).type;
const isType = (schema: unknown, type: string) => typeOf(schema) === type || Array.isArray(typeOf(schema)) && (typeOf(schema) as unknown[]).includes(type);
const keyIn = (schema: Schema, names: readonly string[], type?: string) =>
  names.find(name => name in props(schema) && (!type || isType(props(schema)[name], type)));

const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'file', 'filename'];
const CONTENT_KEYS = ['content', 'contents', 'file_text', 'text'];
const PAIRS = [['oldText', 'newText'], ['old_text', 'new_text'], ['old_string', 'new_string'], ['oldString', 'newString'], ['old_str', 'new_str']] as const;
const ALL_KEYS = ['replace_all', 'replaceAll', 'allowMultiple', 'allow_multiple'];
const pairIn = (schema: Schema) => PAIRS.find(([from, to]) => isType(props(schema)[from], 'string') && isType(props(schema)[to], 'string'));

type EditShape = { kind: 'flat'; pair: readonly [string, string] }
  | { kind: 'list'; key: string; pair: readonly [string, string]; item: Schema }
  | { kind: 'nested'; key: string; pair: readonly [string, string]; item: Schema };

function editShape(schema: Schema): EditShape | undefined {
  const flat = pairIn(schema);
  if (flat) return { kind: 'flat', pair: flat };
  for (const [key, value] of Object.entries(props(schema))) {
    const item = record(record(value).items);
    const listPair = isType(value, 'array') ? pairIn(item) : undefined;
    if (listPair) return { kind: 'list', key, pair: listPair, item };
    const nestedPair = isType(value, 'object') ? pairIn(record(value)) : undefined;
    if (nestedPair) return { kind: 'nested', key, pair: nestedPair, item: record(value) };
  }
}

const ROLES = {
  shell: (tool: ClientTool) => Boolean(keyIn(tool.inputSchema, ['command', 'cmd'], 'string') || keyIn(tool.inputSchema, ['command', 'cmd'], 'array'))
    && !keyIn(tool.inputSchema, PATH_KEYS),
  write: (tool: ClientTool) => Boolean(keyIn(tool.inputSchema, PATH_KEYS, 'string') && keyIn(tool.inputSchema, CONTENT_KEYS, 'string')) && !editShape(tool.inputSchema),
  edit: (tool: ClientTool) => Boolean(keyIn(tool.inputSchema, PATH_KEYS, 'string') && editShape(tool.inputSchema)),
  read: (tool: ClientTool) => /read|view|cat|open/i.test(tool.name) && Boolean(keyIn(tool.inputSchema, PATH_KEYS, 'string'))
    && !keyIn(tool.inputSchema, CONTENT_KEYS) && !editShape(tool.inputSchema),
  grep: (tool: ClientTool) => /grep|search/i.test(tool.name) && Boolean(keyIn(tool.inputSchema, ['pattern', 'query', 'regex'], 'string')),
  find: (tool: ClientTool) => /find|glob/i.test(tool.name) && Boolean(keyIn(tool.inputSchema, ['pattern', 'glob'], 'string')),
  list: (tool: ClientTool) => /^ls$|list/i.test(tool.name) && !keyIn(tool.inputSchema, ['pattern', 'query', 'command'])
    && Boolean(keyIn(tool.inputSchema, PATH_KEYS) || !requiredOf(tool.inputSchema).size),
  tests: (tool: ClientTool) => /test/i.test(tool.name) && Object.values(props(tool.inputSchema)).some(value => isType(value, 'array') && isType(record(value).items, 'string')),
} satisfies Record<string, (tool: ClientTool) => boolean>;
type Role = keyof typeof ROLES;

export class FreebuffToolMap {
  constructor(private readonly tools: readonly ClientTool[], private readonly projectRoot: string, private readonly preferred?: () => string | undefined) {}

  private pick(role: Role): ClientTool | undefined {
    const matches = this.tools.filter(ROLES[role]);
    const preferred = this.preferred?.();
    return matches.find(tool => tool.name === preferred) ?? matches[0];
  }

  // Freebuff's paths are relative to its project root or absolute inside it.
  private path(value: unknown): string {
    const path = typeof value === 'string' ? value.trim() : '';
    if (path === this.projectRoot) return '.';
    if (path.startsWith(this.projectRoot + '/')) return path.slice(this.projectRoot.length + 1) || '.';
    return path;
  }

  private static unavailable(toolName: string): FreebuffToolPlan {
    return { calls: [], finish: () => [{ type: 'json', value: { errorMessage: `${toolName} is unavailable: this client has no tool for it.` } }] satisfies Part[] };
  }

  // Fills only properties the client declares. Optional booleans the
  // client requires default to false.
  private static args(tool: ClientTool, values: Record<string, unknown>) {
    const schema = tool.inputSchema;
    const args: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) if (value !== undefined && key in props(schema)) args[key] = value;
    for (const key of requiredOf(schema)) if (!(key in args) && isType(props(schema)[key], 'boolean')) args[key] = false;
    return args;
  }

  readFiles(filePaths: unknown, fileWindows: unknown): FreebuffToolPlan {
    const paths = (Array.isArray(filePaths) ? filePaths : []).filter((path): path is string => typeof path === 'string' && path.trim() !== '');
    if (!paths.length) return { calls: [], finish: () => ({}) };
    const tool = this.pick('read');
    if (!tool) return { calls: [], finish: () => Object.fromEntries(paths.map(path => [path, 'read_files is unavailable: this client has no tool for it.'])) };
    const schema = tool.inputSchema;
    const pathKey = keyIn(schema, PATH_KEYS, 'string')!;
    const windows = record(fileWindows);
    const calls = paths.map(path => {
      const window = record(windows[path]);
      const offset = typeof window.offset === 'number' ? window.offset : undefined;
      const limit = typeof window.limit === 'number' ? window.limit : undefined;
      const start = keyIn(schema, ['start_line', 'startLine', 'line_start']);
      const end = keyIn(schema, ['end_line', 'endLine', 'line_end']);
      const values: Record<string, unknown> = { [pathKey]: this.path(path) };
      if (keyIn(schema, ['offset'])) values.offset = offset;
      if (keyIn(schema, ['limit'])) values.limit = limit;
      // Freebuff reads a whole text file up to 2,000 lines unless it names a window.
      if (start && (offset !== undefined || requiredOf(schema).has(start))) values[start] = offset ?? 1;
      if (end && (offset !== undefined || limit !== undefined || requiredOf(schema).has(end))) values[end] = (offset ?? 1) + (limit ?? 2000) - 1;
      return { name: tool.name, args: FreebuffToolMap.args(tool, values) };
    });
    return { calls, finish: results => Object.fromEntries(paths.map((path, index) => [path, results[index] ?? ''])) };
  }

  tool(toolName: string, input: unknown): FreebuffToolPlan {
    const value = record(input);
    switch (toolName) {
      case 'write_file': return this.writeFile(value);
      case 'str_replace': return this.strReplace(value);
      case 'run_terminal_command': return this.terminal(value);
      case 'code_search': return this.codeSearch(value);
      case 'glob': return this.glob(value);
      case 'list_directory': return this.listDirectory(value);
      default: return FreebuffToolMap.unavailable(toolName);
    }
  }

  private writeFile(input: Schema): FreebuffToolPlan {
    const tool = this.pick('write');
    if (!tool) return FreebuffToolMap.unavailable('write_file');
    const path = this.path(input.path);
    const args = FreebuffToolMap.args(tool, { [keyIn(tool.inputSchema, PATH_KEYS, 'string')!]: path, [keyIn(tool.inputSchema, CONTENT_KEYS, 'string')!]: input.content });
    return { calls: [{ name: tool.name, args }], finish: ([text]) => [{ type: 'json', value: { file: path, message: text ?? '' } }] satisfies Part[] };
  }

  private strReplace(input: Schema): FreebuffToolPlan {
    const tool = this.pick('edit');
    if (!tool) return FreebuffToolMap.unavailable('str_replace');
    const path = this.path(input.path);
    const pathKey = keyIn(tool.inputSchema, PATH_KEYS, 'string')!;
    const shape = editShape(tool.inputSchema)!;
    const replacements = (Array.isArray(input.replacements) ? input.replacements : []).map(record);
    const item = (replacement: Schema, schema: Schema) => {
      const [from, to] = shape.pair;
      const all = replacement.allowMultiple === true ? keyIn(schema, ALL_KEYS, 'boolean') : undefined;
      return { [from]: replacement.oldString, [to]: replacement.newString, ...(all ? { [all]: true } : {}) };
    };
    const calls = shape.kind === 'list'
      ? [{ name: tool.name, args: FreebuffToolMap.args(tool, { [pathKey]: path, [shape.key]: replacements.map(r => item(r, shape.item)) }) }]
      : replacements.map(r => ({ name: tool.name, args: FreebuffToolMap.args(tool, shape.kind === 'flat'
        ? { [pathKey]: path, ...item(r, tool.inputSchema) }
        : { [pathKey]: path, [shape.key]: item(r, shape.item) }) }));
    if (!calls.length) return { calls: [], finish: () => [{ type: 'json', value: { file: path, errorMessage: 'Replacements cannot be empty' } }] satisfies Part[] };
    return { calls, finish: results => [{ type: 'json', value: { file: path, message: results.join('\n') } }] satisfies Part[] };
  }

  private terminal(input: Schema): FreebuffToolPlan {
    const command = typeof input.command === 'string' ? input.command : '';
    if (input.process_type === 'BACKGROUND') {
      return { calls: [], finish: () => [{ type: 'json', value: { command, errorMessage: 'Background commands are not available in this run. Run the command with process_type SYNC.' } }] satisfies Part[] };
    }
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() && this.path(input.cwd) !== '.' ? this.path(input.cwd) : undefined;
    const shell = this.pick('shell');
    if (shell) {
      const line = cwd ? `cd ${quote(cwd)} && ${command}` : command;
      const key = keyIn(shell.inputSchema, ['command', 'cmd'])!;
      const timeoutKey = keyIn(shell.inputSchema, ['timeout', 'timeout_seconds', 'timeoutSeconds', 'timeout_ms', 'timeoutMs'], 'number')
        ?? keyIn(shell.inputSchema, ['timeout', 'timeout_seconds', 'timeoutSeconds', 'timeout_ms', 'timeoutMs'], 'integer');
      const seconds = typeof input.timeout_seconds === 'number' && input.timeout_seconds > 0 ? input.timeout_seconds : undefined;
      const inMs = timeoutKey && /ms$/i.test(timeoutKey) || timeoutKey && /millisecond|\bms\b/i.test(String(record(props(shell.inputSchema)[timeoutKey]).description ?? ''));
      const args = FreebuffToolMap.args(shell, {
        [key]: isType(props(shell.inputSchema)[key], 'string') ? line : ['bash', '-lc', line],
        ...(timeoutKey && seconds !== undefined ? { [timeoutKey]: inMs ? seconds * 1000 : seconds } : {}),
      });
      return { calls: [{ name: shell.name, args }], finish: ([text = '']) => [{ type: 'json', value: terminalResult(command, text) }] satisfies Part[] };
    }
    // A client without a shell may still run named test files.
    const tests = this.pick('tests');
    const files = command.split(/\s+/).map(token => token.replace(/^['"]|['"]$/g, ''))
      .filter(token => /(?:^|\/)(?:[^/\s]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[^/\s]+\.py|[^/\s]+_test\.(?:go|py))$/.test(token));
    if (tests && files.length) {
      const key = Object.entries(props(tests.inputSchema)).find(([, value]) => isType(value, 'array') && isType(record(value).items, 'string'))![0];
      const paths = files.map(file => cwd ? posix.join(cwd, file) : file);
      return { calls: [{ name: tests.name, args: FreebuffToolMap.args(tests, { [key]: paths }) }], finish: ([text = '']) => [{ type: 'json', value: terminalResult(command, text) }] satisfies Part[] };
    }
    return FreebuffToolMap.unavailable('run_terminal_command');
  }

  private codeSearch(input: Schema): FreebuffToolPlan {
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? this.path(input.cwd) : undefined;
    const flags = shellWords(typeof input.flags === 'string' ? input.flags : '');
    const max = typeof input.maxResults === 'number' && input.maxResults > 0 ? Math.floor(input.maxResults) : 15;
    const grep = this.pick('grep');
    const options = flags && grep ? grepOptions(flags) : undefined;
    if (grep && options) {
      const schema = grep.inputSchema;
      const patternKey = keyIn(schema, ['pattern', 'query', 'regex'], 'string')!;
      const values: Record<string, unknown> = { [patternKey]: pattern, [keyIn(schema, PATH_KEYS) ?? 'path']: cwd };
      const set = (names: string[], value: unknown) => { const key = keyIn(schema, names); if (key && value !== undefined) values[key] = value; };
      set(['ignoreCase', 'ignore_case', 'case_insensitive', '-i'], options.ignoreCase || undefined);
      set(['literal', 'fixed_strings', 'fixedStrings'], options.literal || undefined);
      set(['glob', 'include', 'file_pattern'], options.glob);
      set(['context', 'context_lines'], options.context);
      const unsupported = (options.ignoreCase && !keyIn(schema, ['ignoreCase', 'ignore_case', 'case_insensitive', '-i']))
        || (options.literal && !keyIn(schema, ['literal', 'fixed_strings', 'fixedStrings']))
        || (options.glob !== undefined && !keyIn(schema, ['glob', 'include', 'file_pattern']))
        || (options.context !== undefined && !keyIn(schema, ['context', 'context_lines']));
      if (!unsupported) {
        return { calls: [{ name: grep.name, args: FreebuffToolMap.args(grep, values) }], finish: ([text = '']) => [{ type: 'json', value: { stdout: text } }] satisfies Part[] };
      }
    }
    const shell = this.pick('shell');
    if (!shell || !flags) return FreebuffToolMap.unavailable('code_search');
    // Freebuff's own code_search runs ripgrep with these flags in the project.
    const line = ['rg', '--no-config', '-n', '--no-heading', '--max-count', String(max), ...flags, '-e', pattern, '--', cwd ?? '.'].map(quote).join(' ');
    return this.shellPlan(shell, line, text => ({ stdout: text }));
  }

  private glob(input: Schema): FreebuffToolPlan {
    const pattern = typeof input.pattern === 'string' ? input.pattern : '';
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() && this.path(input.cwd) !== '.' ? this.path(input.cwd) : undefined;
    const max = typeof input.max_results === 'number' && input.max_results > 0 ? Math.floor(input.max_results) : undefined;
    const files = (text: string) => text.split('\n').map(line => line.trim()).filter(Boolean);
    const find = this.pick('find');
    if (find) {
      const schema = find.inputSchema;
      const args = FreebuffToolMap.args(find, { [keyIn(schema, ['pattern', 'glob'], 'string')!]: pattern, [keyIn(schema, PATH_KEYS) ?? 'path']: cwd, [keyIn(schema, ['limit', 'max_results', 'maxResults']) ?? 'limit']: max });
      return { calls: [{ name: find.name, args }], finish: ([text = '']) => [{ type: 'json', value: { files: files(text), count: files(text).length } }] satisfies Part[] };
    }
    const shell = this.pick('shell');
    if (!shell) return FreebuffToolMap.unavailable('glob');
    const line = ['rg', '--no-config', '--files', '--glob', pattern, ...(cwd ? ['--', cwd] : [])].map(quote).join(' ') + (max ? ` | head -n ${max}` : '');
    return this.shellPlan(shell, line, text => ({ files: files(text), count: files(text).length }));
  }

  private listDirectory(input: Schema): FreebuffToolPlan {
    const path = typeof input.path === 'string' && input.path.trim() ? this.path(input.path) : '.';
    const entries = (text: string) => {
      const lines = text.split('\n').map(line => line.trim()).filter(line => line && line !== './' && line !== '../');
      return { files: lines.filter(line => !line.endsWith('/')), directories: lines.filter(line => line.endsWith('/')).map(line => line.slice(0, -1)), path };
    };
    const list = this.pick('list');
    if (list) {
      const args = FreebuffToolMap.args(list, { [keyIn(list.inputSchema, PATH_KEYS) ?? 'path']: path });
      return { calls: [{ name: list.name, args }], finish: ([text = '']) => [{ type: 'json', value: entries(text) }] satisfies Part[] };
    }
    const shell = this.pick('shell');
    if (!shell) return FreebuffToolMap.unavailable('list_directory');
    return this.shellPlan(shell, `ls -1Ap -- ${quote(path)}`, entries);
  }

  private shellPlan(shell: ClientTool, line: string, value: (text: string) => Record<string, unknown>): FreebuffToolPlan {
    const key = keyIn(shell.inputSchema, ['command', 'cmd'])!;
    const args = FreebuffToolMap.args(shell, { [key]: isType(props(shell.inputSchema)[key], 'string') ? line : ['bash', '-lc', line] });
    return { calls: [{ name: shell.name, args }], finish: ([text = '']) => [{ type: 'json', value: value(text) }] satisfies Part[] };
  }
}

function terminalResult(command: string, text: string) {
  const exit = /(?:^|\n)\s*Command exited with code (-?\d+)\s*$/.exec(text);
  return { command, stdout: text, ...(exit ? { exitCode: Number(exit[1]) } : {}) };
}

const quote = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

// Splits ripgrep flags the way a shell would, without expansion. Returns
// undefined for input a shell would treat specially.
function shellWords(text: string): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quoteChar: string | undefined;
  for (const char of text) {
    if (quoteChar) {
      if (char === quoteChar) quoteChar = undefined;
      else word = (word ?? '') + char;
    } else if (char === '"' || char === "'") {
      quoteChar = char;
      word ??= '';
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (/[;&|<>`$\\(){}\n]/.test(char)) {
      return undefined;
    } else word = (word ?? '') + char;
  }
  if (quoteChar) return undefined;
  if (word !== undefined) words.push(word);
  return words;
}

function grepOptions(flags: string[]) {
  const options: { ignoreCase?: boolean; literal?: boolean; glob?: string; context?: number } = {};
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i]!;
    const next = () => flags[++i];
    if (flag === '-i' || flag === '--ignore-case') options.ignoreCase = true;
    else if (flag === '-F' || flag === '--fixed-strings') options.literal = true;
    else if ((flag === '-g' || flag === '--glob') && options.glob === undefined) {
      const glob = next();
      if (glob === undefined) return undefined;
      options.glob = glob;
    }
    else if (flag.startsWith('--glob=') && options.glob === undefined) options.glob = flag.slice(7);
    else if (/^-[ABC]$/.test(flag) || /^--(?:after|before)?-?context$/.test(flag)) {
      const value = Number(next());
      if (!Number.isInteger(value) || value < 0) return undefined;
      options.context = Math.max(options.context ?? 0, value);
    } else return undefined;
  }
  return options;
}

// ---- Bridge -------------------------------------------------------------

// A loopback endpoint the patched bundle calls for each local tool. Each call
// becomes ordinary client tool calls; the reply waits for their results.
export async function withFreebuffBridge<T>(endpoint: NativeToolEndpoint, projectRoot: string, signal: AbortSignal,
  run: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const token = randomBytes(32).toString('hex');
  const map = new FreebuffToolMap(endpoint.tools, projectRoot, () => endpoint.expectedTool()?.name);
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BRIDGE_BYTES) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      void (async () => {
        const body = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        const plan = body.kind === 'files' ? map.readFiles(body.filePaths, body.fileWindows)
          : body.kind === 'tool' && typeof body.toolName === 'string' ? map.tool(body.toolName, body.input) : undefined;
        if (!plan) return send(400, { error: 'Unknown bridge request' });
        const results = await Promise.all(plan.calls.map(call => endpoint.callTool(call.name, call.args)));
        send(200, { result: plan.finish(results) });
      })().catch((error: unknown) => send(500, { error: error instanceof Error ? error.message : 'Tool call failed' }));
    });
  });
  // Client tools can run for minutes; the session's own idle limit applies.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.listen({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening', { signal });
  const close = () => { server.close(); server.closeAllConnections(); };
  signal.addEventListener('abort', close, { once: true });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Freebuff bridge unavailable');
    return await run({ GRUNT_FREEBUFF_BRIDGE_URL: `http://127.0.0.1:${address.port}/`, GRUNT_FREEBUFF_BRIDGE_TOKEN: token, BUN_BE_BUN: '1' });
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
