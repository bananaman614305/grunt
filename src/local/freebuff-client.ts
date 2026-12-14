import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, posix } from 'node:path';
import { FREEBUFF_PINNED_VERSION } from '../registry.js';
import type { NativeToolEndpoint } from './mcp-tool-proxy.js';
import { shellQuote } from './process-utils.js';
import { asRecord } from './plain-object.js';

// Freebuff ships as a Bun-compiled binary. Grunt pins and verifies the binary
// inside the read-only package folder at install time, reads the JavaScript
// bundle out of that pinned binary, changes only where local tools run,
// and starts that bundle with the same binary acting as Bun (BUN_BE_BUN=1).
// Every other part of the app (agent, requests, device key, login) is stock.
export const FREEBUFF_CLIENT_VERSION = FREEBUFF_PINNED_VERSION;
export const FREEBUFF_BINARY = 'bin/freebuff';
export const FREEBUFF_ARCHIVE_ENTRIES: ReadonlySet<string> = new Set(['freebuff', 'tree-sitter.wasm']);
export const FREEBUFF_NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org';
export const FREEBUFF_RELEASE_DOWNLOAD_ORIGIN = 'https://codebuff.com';
const STRICT_FREEBUFF_RELEASE_VERSION =
  /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-(?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d{0,8}|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const BUNDLE_DIR = '.grunt-freebuff-client';
const BUNFS_ROOT = '/$bunfs/root/';
const TRAILER = Buffer.from('\n---- Bun! ----\n');
const MODULE_RECORD_BYTES = 52;
const MAX_BRIDGE_BYTES = 16 * 1024 * 1024;

export type FreebuffTargetKey =
  | 'linux-x64'
  | 'linux-x64-baseline'
  | 'linux-arm64'
  | 'darwin-x64'
  | 'darwin-x64-baseline'
  | 'darwin-arm64';

export function isStrictFreebuffReleaseVersion(version: string): boolean {
  return STRICT_FREEBUFF_RELEASE_VERSION.test(version);
}

export function parseCpuinfoAvx2(text: string): boolean | undefined {
  if (!/^flags\s*:/m.test(text)) return undefined;
  return /^flags\s*:.*\bavx2\b/m.test(text);
}

export function parseSysctlAvx2(output: string): boolean | undefined {
  const value = output.trim();
  if (value === '1') return true;
  if (value === '0') return false;
  return undefined;
}

export function probeCpuAvx2(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): boolean | undefined {
  if (arch !== 'x64') return undefined;
  if (platform === 'linux') {
    try {
      return parseCpuinfoAvx2(readFileSync('/proc/cpuinfo', 'utf8'));
    } catch {
      return undefined;
    }
  }
  if (platform === 'darwin') {
    // x64 Node on Apple Silicon runs under Rosetta, where sysctl reflects the host CPU.
    if (/\bApple\b/.test(cpus()[0]?.model ?? '')) return undefined;
    try {
      return parseSysctlAvx2(
        execFileSync('/usr/sbin/sysctl', ['-n', 'hw.optional.avx2_0'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000
        })
      );
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function resolveFreebuffTargetKey(options?: {
  platform?: NodeJS.Platform;
  arch?: string;
  hasAvx2?: boolean | undefined;
}): FreebuffTargetKey | undefined {
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  if (platform === 'linux' && arch === 'arm64') return 'linux-arm64';
  if (platform === 'darwin' && arch === 'arm64') return 'darwin-arm64';
  if (platform === 'linux' && arch === 'x64') {
    const hasAvx2 = options && 'hasAvx2' in options ? options.hasAvx2 : probeCpuAvx2(platform, arch);
    return hasAvx2 === false ? 'linux-x64-baseline' : 'linux-x64';
  }
  if (platform === 'darwin' && arch === 'x64') {
    const hasAvx2 = options && 'hasAvx2' in options ? options.hasAvx2 : probeCpuAvx2(platform, arch);
    return hasAvx2 === false ? 'darwin-x64-baseline' : 'darwin-x64';
  }
  return undefined;
}

export function extractFreebuffChecksum(
  packageJson: unknown,
  expectedVersion: string,
  targetKey: FreebuffTargetKey
): string | undefined {
  const pkg = record(packageJson);
  if (pkg.name !== 'freebuff' || pkg.version !== expectedVersion) return undefined;
  const checksums = record(pkg.binaryChecksums);
  const checksum = checksums[targetKey];
  if (typeof checksum !== 'string' || !SHA256_HEX.test(checksum)) return undefined;
  return checksum.toLowerCase();
}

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

interface FreebuffPatchSpec {
  readonly mcpConfig: string;
  readonly overrides: string;
  readonly readFn: string;
  readonly pathsArg: string;
  readonly readHelper: string;
  readonly fileWindows: string;
  readonly filePath: string;
  readonly optionalResult: string;
  readonly projectFence: string;
}

function buildPatches(spec: FreebuffPatchSpec): readonly { anchor: string; replacement: string }[] {
  return [
    {
      // requestToolCall hands the local tools to Grunt through the SDK's own
      // per-tool override hook; the app keeps its own overrides (ask_user).
      anchor: `mcpConfig:${spec.mcpConfig}},overrides:${spec.overrides}??{},`,
      replacement: `mcpConfig:${spec.mcpConfig}},overrides:globalThis.__gruntFreebuffBridge?{...${spec.overrides},...globalThis.__gruntFreebuffBridge.tools}:${spec.overrides}??{},`,
    },
    {
      // read_files reaches the client through the same reader, so the app's
      // ignore rules for secret files still apply.
      anchor: `let ${spec.readFn}=(${spec.pathsArg})=>${spec.readHelper}({filePaths:${spec.pathsArg},fileWindows:${spec.fileWindows},override:${spec.overrides}?.read_files,`,
      replacement: `let ${spec.readFn}=(${spec.pathsArg})=>${spec.readHelper}({filePaths:${spec.pathsArg},fileWindows:${spec.fileWindows},override:globalThis.__gruntFreebuffBridge?.readFiles??${spec.overrides}?.read_files,`,
    },
    {
      // write_file and str_replace read the file they change through the
      // client too, so Freebuff works out the change against the client's file.
      anchor: `requestOptionalFile:async({filePath:${spec.filePath}})=>{let ${spec.optionalResult}=await ${spec.readHelper}({filePaths:[${spec.filePath}],override:${spec.overrides}?.read_files,`,
      replacement: `requestOptionalFile:async({filePath:${spec.filePath}})=>{let ${spec.optionalResult}=await ${spec.readHelper}({filePaths:[${spec.filePath}],override:globalThis.__gruntFreebuffBridge?.readOptional??${spec.overrides}?.read_files,`,
    },
    {
      // The app's project fence resolves paths in its own (empty) folder; the
      // client applies its own rules to its project.
      anchor: `if(!${spec.projectFence}||${spec.overrides}?.read_files)return ${spec.readFn}(${spec.filePath});`,
      replacement: `if(!${spec.projectFence}||${spec.overrides}?.read_files||globalThis.__gruntFreebuffBridge)return ${spec.readFn}(${spec.filePath});`,
    },
  ];
}

// Verified anchor sets for all six supported Freebuff 0.2.39 release artifacts
// (linux-x64 / linux-x64-baseline, linux-arm64, darwin-x64 / darwin-x64-baseline, darwin-arm64).
// Exactly one set must match uniquely; any other build fails closed.
const PATCH_SETS: readonly (readonly { anchor: string; replacement: string }[])[] = [
  // linux-x64 & linux-x64-baseline
  buildPatches({ mcpConfig: 'r$', overrides: 'O', readFn: 'w$', pathsArg: 'zL', readHelper: 'dYA', fileWindows: 'oA', filePath: 'M$', optionalResult: 'oA', projectFence: 'sA' }),
  // linux-arm64
  buildPatches({ mcpConfig: 'tT', overrides: 'I', readFn: 'iT', pathsArg: 'UA', readHelper: 'oF_', fileWindows: 'r_', filePath: 'HT', optionalResult: 'r_', projectFence: 's_' }),
  // darwin-x64 & darwin-x64-baseline
  buildPatches({ mcpConfig: 'rL', overrides: 'S', readFn: 'kL', pathsArg: 'yI', readHelper: 'wVA', fileWindows: 'tA', filePath: 'FL', optionalResult: 'tA', projectFence: 'sA' }),
  // darwin-arm64
  buildPatches({ mcpConfig: 'sR', overrides: 'S', readFn: 'mR', pathsArg: 'b9', readHelper: 'SLA', fileWindows: 'rA', filePath: '$R', optionalResult: 'rA', projectFence: 'tA' }),
];

// Runs before the bundle body. It reads the bridge address once, removes it
// and BUN_BE_BUN from the environment so the app's child processes never see
// them, and exposes the bridge to the patched call sites.
export const FREEBUFF_PRELUDE = `;(()=>{const e=process.env,u=e.GRUNT_FREEBUFF_BRIDGE_URL,k=e.GRUNT_FREEBUFF_BRIDGE_TOKEN;delete e.GRUNT_FREEBUFF_BRIDGE_URL;delete e.GRUNT_FREEBUFF_BRIDGE_TOKEN;delete e.BUN_BE_BUN;if(!u||!k)return;`
  + `const c=async(b)=>{const r=await fetch(u,{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+k},body:JSON.stringify(b),timeout:false});let j;try{j=await r.json()}catch{j={}}if(!r.ok)throw new Error(typeof j.error==="string"?j.error:"Tool call failed");return j.result};`
  + `const t=(n)=>(input,o)=>c({kind:"tool",toolName:n,input,toolCallId:o&&o.toolCallId});`
  + `globalThis.__gruntFreebuffBridge=Object.freeze({tools:Object.freeze({${FREEBUFF_LOCAL_TOOLS.map(name => `${name}:t(${JSON.stringify(name)})`).join(',')}}),`
  + `readFiles:(r)=>c({kind:"files",filePaths:r.filePaths,fileWindows:r.fileWindows}),readOptional:(r)=>c({kind:"optional",filePaths:r.filePaths})})})();\n`;

export function patchFreebuffBundle(source: string, assets: Map<string, string>): string {
  if (!source.includes(`CODEBUFF_CLI_VERSION:"${FREEBUFF_CLIENT_VERSION}"`)) {
    throw new Error(`Freebuff ${FREEBUFF_CLIENT_VERSION} is required for client tool calls`);
  }
  const hasUniqueAnchor = (text: string, anchor: string) => {
    const first = text.indexOf(anchor);
    return first >= 0 && text.indexOf(anchor, first + 1) < 0;
  };
  const matchingSets = PATCH_SETS.filter(set => set.every(({ anchor }) => hasUniqueAnchor(source, anchor)));
  if (matchingSets.length !== 1) throw new Error('Freebuff bundle does not match the tool-call patch');
  let patched = source;
  for (const { anchor, replacement } of matchingSets[0]!) {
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

// Extracts and patches the pinned binary once per binary build and patch. Both the
// pinned executable and extracted bundle live under the app package folder, which
// the sandbox mounts read-only.
export async function prepareFreebuffClient(options: { pkg: string; visiblePkg: string; binaryRelPath?: string }): Promise<PreparedFreebuffClient> {
  const binaryPath = join(options.pkg, options.binaryRelPath ?? FREEBUFF_BINARY);
  const binary = await readFile(binaryPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error('The Freebuff app binary is not installed');
    throw error;
  });
  const key = createHash('sha256').update(binary).update(JSON.stringify(PATCH_SETS)).update(FREEBUFF_PRELUDE).digest('hex').slice(0, 32);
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
  try {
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
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { bundle };
}

// ---- Tool mapping -------------------------------------------------------

type ClientTool = NativeToolEndpoint['tools'][number];
type Schema = Record<string, unknown>;
type Part = { type: 'json'; value: Record<string, unknown> };
type ClientCall = { name: string; args: Record<string, unknown> };
export interface FreebuffToolPlan { calls: ClientCall[]; finish(results: string[]): unknown }

const record = (value: unknown): Schema => asRecord(value) ?? {};
const props = (schema: Schema): Schema => record(schema.properties);
const requiredOf = (schema: Schema) => new Set(Array.isArray(schema.required) ? schema.required.filter((key): key is string => typeof key === 'string') : []);
const typeOf = (schema: unknown) => record(schema).type;
const isType = (schema: unknown, type: string) => typeOf(schema) === type || Array.isArray(typeOf(schema)) && (typeOf(schema) as unknown[]).includes(type);
const keyIn = (schema: Schema, names: readonly string[], type?: string) =>
  names.find(name => name in props(schema) && (!type || isType(props(schema)[name], type)));

const PATH_KEYS = ['path', 'file_path', 'filePath', 'filepath', 'file', 'filename'];
const CONTENT_KEYS = ['content', 'contents', 'file_text', 'text'];
const PAIRS = [['oldText', 'newText'], ['old_text', 'new_text'], ['old_string', 'new_string'], ['oldString', 'newString'], ['old_str', 'new_str']] as const;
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

  // Whole files the client returned, by client path. write_file and
  // str_replace read the file again before changing it; answering that from
  // here saves a client turn. Any change through the client drops it.
  private readonly files = new Map<string, string | null>();

  readFiles(filePaths: unknown, fileWindows: unknown, optional = false): FreebuffToolPlan {
    const requested = (Array.isArray(filePaths) ? filePaths : []).filter((path): path is string => typeof path === 'string' && path.trim() !== '');
    const known = optional ? requested.filter(path => this.files.has(this.path(path))) : [];
    const paths = requested.filter(path => !known.includes(path));
    const cached = () => Object.fromEntries(known.map(path => [path, this.files.get(this.path(path))!]));
    if (!paths.length) return { calls: [], finish: () => cached() };
    const tool = this.pick('read');
    if (!tool) return { calls: [], finish: () => ({ ...cached(), ...Object.fromEntries(paths.map(path => [path, 'read_files is unavailable: this client has no tool for it.'])) }) };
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
    return { calls, finish: results => ({ ...cached(), ...Object.fromEntries(paths.map((path, index) => {
      // Freebuff treats a missing file as null, so write_file creates it instead of patching an error message.
      const content = missingFile(results[index] ?? '') ? null : results[index] ?? '';
      if (!record(windows[path]).offset && !record(windows[path]).limit) this.files.set(this.path(path), content);
      return [path, content];
    })) }) };
  }

  tool(toolName: string, input: unknown): FreebuffToolPlan {
    const value = record(input);
    // The whole file Freebuff last read through the client, which its change was made against.
    const changed = this.path(toolName === 'apply_patch' ? record(value.operation).path : value.path);
    const known = this.files.get(changed);
    const original = typeof known === 'string' ? known : undefined;
    if (['write_file', 'str_replace', 'apply_patch'].includes(toolName)) this.files.delete(changed);
    else if (toolName === 'run_terminal_command') this.files.clear();
    switch (toolName) {
      case 'write_file':
      case 'str_replace': return this.fileChange(value, original);
      case 'apply_patch': return this.applyPatch(record(value.operation), original);
      case 'run_terminal_command': return this.terminal(value);
      case 'code_search': return this.codeSearch(value);
      case 'glob': return this.glob(value);
      case 'list_directory': return this.listDirectory(value);
      default: return FreebuffToolMap.unavailable(toolName);
    }
  }

  // Freebuff works out write_file and str_replace itself (including
  // allowMultiple) against the file it read through the client, then sends
  // either the whole new file or a unified diff of the change.
  private fileChange(input: Schema, original?: string): FreebuffToolPlan {
    const path = this.path(input.path);
    const content = typeof input.content === 'string' ? input.content : '';
    const failed = (message: string) => [{ type: 'json', value: { file: path, errorMessage: message, patch: content } }] satisfies Part[];
    const done = (texts: string[]) => texts.every(text => confirmed(text, path))
      ? [{ type: 'json', value: { file: path, message: texts.join('\n') } }] satisfies Part[]
      : failed(texts.join('\n') || 'Failed to apply patch.');
    const reject = (message: string) => ({ calls: [], finish: () => failed(message) });
    if (input.type === 'file') return this.writeWhole(path, content, done) ?? FreebuffToolMap.unavailable('write_file');
    const hunks = unifiedHunks(content);
    if (!hunks?.length) return reject('Failed to apply patch.');
    // A hunk that replaces an empty file has nothing to match.
    if (hunks.length === 1 && hunks[0]!.from === '') return this.writeWhole(path, hunks[0]!.to, done) ?? FreebuffToolMap.unavailable('str_replace');
    return this.edits(path, hunks, done, reject, original) ?? FreebuffToolMap.unavailable('str_replace');
  }

  // Codex-style operations: create, update by context hunks, or delete.
  private applyPatch(operation: Schema, original?: string): FreebuffToolPlan {
    const path = this.path(operation.path);
    const diff = typeof operation.diff === 'string' ? fencedDiff(operation.diff) : '';
    const fail = (message: string) => ({ calls: [], finish: () => [{ type: 'json', value: { errorMessage: message } }] satisfies Part[] });
    const applied = (action: string) => (texts: string[]) => texts.every(text => confirmed(text, path))
      ? [{ type: 'json', value: { message: texts.join('\n'), applied: [{ file: path, action }] } }] satisfies Part[]
      : [{ type: 'json', value: { errorMessage: texts.join('\n') || `Failed to ${action} ${path}` } }] satisfies Part[];
    if (!path) return fail('Missing or invalid operation object.');
    if (operation.type === 'create_file') {
      const lines = patchBody(diff).filter(line => !/^(?:@@|\*\*\*)/.test(line));
      const bad = lines.find(line => !line.startsWith('+'));
      if (bad !== undefined) return fail(`Invalid Add File Line: ${bad}`);
      return this.writeWhole(path, lines.map(line => line.slice(1)).join('\n'), applied('add')) ?? FreebuffToolMap.unavailable('apply_patch');
    }
    if (operation.type === 'delete_file') {
      const shell = this.pick('shell');
      if (!shell) return FreebuffToolMap.unavailable('apply_patch');
      // The removal counts only if the client's output carries this run's marker, printed after rm succeeds.
      const marker = `grunt-deleted-${randomBytes(8).toString('hex')}`;
      return this.shellPlan(shell, `rm -- ${quote(path)} && printf '%s\\n' ${marker}`, text => text.split('\n').some(line => line.trim() === marker)
        ? { message: `Deleted ${path}`, applied: [{ file: path, action: 'delete' }] }
        : { errorMessage: text || `Failed to delete ${path}` });
    }
    if (operation.type !== 'update_file') return fail('Missing or invalid operation object.');
    const hunks = patchSections(diff);
    if (typeof hunks === 'string') return fail(hunks);
    return this.edits(path, hunks, applied('update'), fail, original) ?? FreebuffToolMap.unavailable('apply_patch');
  }

  private writeWhole(path: string, content: string, finish: (results: string[]) => unknown): FreebuffToolPlan | undefined {
    const tool = this.pick('write');
    if (!tool) return;
    const args = FreebuffToolMap.args(tool, { [keyIn(tool.inputSchema, PATH_KEYS, 'string')!]: path, [keyIn(tool.inputSchema, CONTENT_KEYS, 'string')!]: content });
    return { calls: [{ name: tool.name, args }], finish };
  }

  // A client edit tool that takes a list gets every hunk in one call;
  // otherwise each hunk is its own call. Hunks are first fixed to their place
  // in the file Freebuff read, so text that repeats elsewhere still matches once.
  private edits(path: string, hunks: Hunk[], finish: (results: string[]) => unknown, reject: (message: string) => FreebuffToolPlan, original?: string): FreebuffToolPlan | undefined {
    const tool = this.pick('edit');
    if (!tool) return;
    if (original !== undefined) {
      const anchored = anchoredHunks(original, hunks);
      // A hunk that does not fit the file is refused, never searched for elsewhere.
      if (typeof anchored === 'string') return reject(anchored);
      hunks = anchored;
    }
    const pathKey = keyIn(tool.inputSchema, PATH_KEYS, 'string')!;
    const shape = editShape(tool.inputSchema)!;
    const item = ({ from, to }: Hunk) => ({ [shape.pair[0]]: from, [shape.pair[1]]: to });
    const calls = shape.kind === 'list'
      ? [{ name: tool.name, args: FreebuffToolMap.args(tool, { [pathKey]: path, [shape.key]: hunks.map(item) }) }]
      : hunks.map(hunk => ({ name: tool.name, args: FreebuffToolMap.args(tool, shape.kind === 'flat'
        ? { [pathKey]: path, ...item(hunk) }
        : { [pathKey]: path, [shape.key]: item(hunk) }) }));
    return { calls, finish };
  }

  private terminal(input: Schema): FreebuffToolPlan {
    const command = typeof input.command === 'string' ? input.command : '';
    const cwd = typeof input.cwd === 'string' && input.cwd.trim() && this.path(input.cwd) !== '.' ? this.path(input.cwd) : undefined;
    const shell = this.pick('shell');
    const inCwd = (line: string) => cwd ? `cd -- ${quote(cwd)} && ${line}` : line;
    if (input.process_type === 'BACKGROUND') {
      if (!shell) return FreebuffToolMap.unavailable('run_terminal_command');
      // Like Freebuff, start it detached with its output in two log files and return at once.
      const line = 'd=$(mktemp -d "${TMPDIR:-/tmp}/codebuff-process-XXXXXX") && '
        + inCwd(`{ nohup bash -c ${quote(command)} >"$d/stdout.log" 2>"$d/stderr.log" </dev/null & printf 'pid=%s dir=%s\\n' "$!" "$d"; }`);
      return this.shellPlan(shell, line, text => {
        const started = /pid=(\d+) dir=(\S+)/.exec(text);
        if (!started) return { command, errorMessage: text || 'Failed to start background command' };
        const [stdoutPath, stderrPath] = [`${started[2]}/stdout.log`, `${started[2]}/stderr.log`];
        return { command, processId: Number(started[1]), backgroundProcessStatus: 'running', stdoutPath, stderrPath,
          message: `Started background command. Check readiness and logs at ${stdoutPath} and ${stderrPath}; starting is not proof of success. Use subsequent terminal calls to inspect or stop PID ${started[1]}.` };
      });
    }
    if (shell) {
      const line = inCwd(cwd ? `bash -c ${quote(command)}` : command);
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

// The read error a client returns for a file that does not exist.
const missingFile = (text: string) => text.length < 1000 && !text.includes('\n')
  && /^(?:error:\s*)?(?:ENOENT\b|(?:file not found|no such file or directory)\b)/i.test(text.trim());

// line is the 1-based first line of `from` in the file, when the diff gives it.
type Hunk = { from: string; to: string; line?: number };

// Hunks of the unified diff Freebuff sends for write_file and str_replace.
// Each hunk's context and removed lines are the text the client replaces.
function unifiedHunks(diff: string): Hunk[] | undefined {
  const eol = diff.includes('\r\n') ? '\r\n' : '\n';
  const lines = diff.split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
  const hunks: Hunk[] = [];
  let hunk: { from: string[]; to: string[] } | undefined;
  // Each kept line carries its line ending unless the diff marks it as the file's last line without one.
  const add = (side: string[], text: string) => side.push(text + eol);
  let at: number | undefined;
  const close = () => { if (hunk) hunks.push({ from: hunk.from.join(''), to: hunk.to.join(''), ...(at ? { line: at } : {}) }); };
  for (const [index, line] of lines.entries()) {
    if (line.startsWith('@@')) {
      close();
      hunk = { from: [], to: [] };
      // "-5,0" inserts after line 5; otherwise the old side starts at that line.
      const range = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
      at = range ? Number(range[1]) + (range[2] === '0' ? 1 : 0) : undefined;
      continue;
    }
    if (!hunk) { if (line.startsWith('---') || line.startsWith('+++') || line.startsWith('Index:') || line.startsWith('====') || line === '') continue; return; }
    if (line.startsWith('\\')) continue;
    if (line === '' && index === lines.length - 1) continue;
    const noEol = lines[index + 1]?.startsWith('\\') === true;
    const marker = line === '' ? ' ' : line[0];
    const text = line.slice(1);
    const put = (side: string[]) => noEol ? side.push(text) : add(side, text);
    if (marker === ' ') { put(hunk.from); put(hunk.to); }
    else if (marker === '-') put(hunk.from);
    else if (marker === '+') put(hunk.to);
    else return;
  }
  close();
  return hunks;
}

// Places each hunk in the original file: at its stated line, or for hunks
// without one, at the next match after the previous hunk. Each one then gains
// surrounding lines of the file until its text occurs only once, and hunks
// whose text would overlap merge, so a client edit tool that needs unique,
// separate matches applies them where Freebuff meant. The client still checks
// the text against the file before it writes. Returns an error when a hunk's
// text is not at its stated line, or not found after the previous hunk.
function anchoredHunks(original: string, hunks: Hunk[]): Hunk[] | string {
  const misfit = (hunk: Hunk) => hunk.line === undefined
    ? 'Failed to find the expected lines for a patch hunk.'
    : `Failed to apply patch: the file does not have the expected text at line ${hunk.line}.`;
  const lines = original.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (!lines.length) return misfit(hunks[0] ?? { from: '', to: '' });
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length);
  const text = (from: number, to: number) => original.slice(starts[from], starts[to]);
  const unique = (value: string) => { const first = original.indexOf(value); return value !== '' && first >= 0 && original.indexOf(value, first + 1) < 0; };
  // Lines compare without their endings, so an LF diff fits a CRLF file; the
  // replacement takes the file's line ending.
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const bare = (line: string) => line.replace(/\r?\n$/, '');
  const spans: { start: number; end: number; to: string; before: number; after: number }[] = [];
  let next = 0;
  for (const hunk of hunks) {
    const want = hunk.from.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    // A diff section that ends at the end of the file (no line ending given) may
    // still end on the file's last line ending; a positioned hunk must match exactly.
    const atEof = hunk.line === undefined && want.length > 0 && !want.at(-1)!.endsWith('\n');
    const fits = (line: number) => line >= next && line + want.length <= lines.length && (!atEof || line + want.length === lines.length)
      && want.every((part, index) => bare(part) === bare(lines[line + index]!)
        && (part.endsWith('\n') === lines[line + index]!.endsWith('\n') || atEof && index === want.length - 1));
    let start = hunk.line === undefined ? undefined : hunk.line - 1;
    if (start === undefined) { start = next; while (start <= lines.length && !fits(start)) start++; }
    if (!fits(start)) return misfit(hunk);
    const end = start + want.length;
    let to = hunk.to.replace(/\r?\n/g, eol);
    if (atEof && lines[end - 1]!.endsWith('\n') && to && !to.endsWith('\n')) to += eol;
    let [before, after] = [start, end];
    while (!unique(text(before, after)) && (before > 0 || after < lines.length)) {
      if (before > 0) before--;
      if (after < lines.length) after++;
    }
    if (!unique(text(before, after))) return misfit(hunk);
    spans.push({ start, end, to, before, after });
    next = end;
  }
  const groups: { before: number; after: number; spans: typeof spans }[] = [];
  for (const span of [...spans].sort((x, y) => x.before - y.before)) {
    const group = groups.at(-1);
    if (group && span.before < group.after) { group.after = Math.max(group.after, span.after); group.spans.push(span); }
    else groups.push({ before: span.before, after: span.after, spans: [span] });
  }
  return groups.map(({ before, after, spans: group }) => {
    group.sort((x, y) => x.start - y.start);
    let to = text(before, group[0]!.start);
    for (const [index, span] of group.entries()) to += span.to + text(span.end, group[index + 1]?.start ?? after);
    return { from: text(before, after), to };
  });
}

// Freebuff accepts an apply_patch diff wrapped in a Markdown code fence.
function fencedDiff(diff: string) {
  return /```diff\r?\n([\s\S]*?)\r?\n```/i.exec(diff)?.[1] ?? /^```(?:[\w-]+)?\r?\n([\s\S]*?)\r?\n```$/.exec(diff.trim())?.[1] ?? diff;
}

const diffLines = (diff: string) => diff.split(/\r?\n/).filter((line, index, all) => !(index === all.length - 1 && line === ''));

// The patch lines after any file header. "--- a" and "+++ b" are a header only
// as a pair before the first hunk line; later, "+++x" is the added line "++x".
function patchBody(diff: string): string[] {
  const lines = diffLines(diff);
  let start = 0;
  for (;;) {
    if (/^\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File:)/.test(lines[start] ?? '')) start++;
    else if (lines[start]?.startsWith('--- ') && lines[start + 1]?.startsWith('+++ ')) start += 2;
    else return lines.slice(start);
  }
}

const confirmed = (reply: string, path: string) => {
  const text = reply.split(path).join('').trim();
  return (/^(?:ok|okay|done)\b/i.test(text) || /\b(?:success(?:ful|fully)?|succeeded|wrote|written|replaced|updated|created|applied|saved|edited)\b/i.test(text))
    && !/^(?:error\b|failed\b|failure\b|could not\b|couldn't\b|cannot\b|can't\b|unable to\b|no such\b|not found\b|permission denied\b)/i.test(text)
    && !/^E[A-Z]{3,}\b/.test(text)
    && !/\b(?:not|never|wasn't|weren't)\s+(?:been\s+)?(?:successfully\s+)?(?:applied|written|saved|replaced|updated|created|edited|changed)\b/i.test(text)
    && !/\b(?:found \d+ occurrences|must be unique|overlap in|no changes made|must not be empty|file not found|no such file)\b|command exited with code [1-9]/i.test(text);
};

// Codex-style update hunks: sections split at "@@" lines, with " " context,
// "-" removed and "+" added lines (an empty line is empty context). Each
// section's context and removed lines are the text the client replaces.
function patchSections(diff: string): Hunk[] | string {
  const sections: { from: string[]; to: string[]; eof: boolean }[] = [];
  let section: (typeof sections)[number] | undefined;
  for (const line of patchBody(diff)) {
    if (/^\*\*\* (?:Begin|End) Patch|^\*\*\* (?:Update|Add|Delete) File:/.test(line)) continue;
    if (line.startsWith('@@')) { section = { from: [], to: [], eof: false }; sections.push(section); continue; }
    if (line === '*** End of File') { if (section) section.eof = true; continue; }
    if (!section) { section = { from: [], to: [], eof: false }; sections.push(section); }
    const marker = line === '' ? ' ' : line[0];
    const text = line.slice(1);
    if (marker === ' ') { section.from.push(text); section.to.push(text); }
    else if (marker === '-') section.from.push(text);
    else if (marker === '+') section.to.push(text);
    else return `Invalid Line: ${line}`;
  }
  const hunks = sections.filter(s => s.from.length || s.to.length);
  if (!hunks.length) return 'Patch produced no content changes';
  if (hunks.some(s => !s.from.length)) return 'Each update hunk needs context or removed lines to locate it.';
  // Whole lines match unless the section ends at the end of the file.
  return hunks.map(s => ({ from: s.from.join('\n') + (s.eof ? '' : '\n'), to: s.to.join('\n') + (s.eof || !s.to.length ? '' : '\n') }));
}

function terminalResult(command: string, text: string) {
  const exit = /(?:^|\n)\s*Command exited with code (-?\d+)\s*$/.exec(text);
  return { command, stdout: text, ...(exit ? { exitCode: Number(exit[1]) } : {}) };
}

const quote = (value: string) => /^[\w@%+=:,./-]+$/.test(value) ? value : shellQuote(value);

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
      if (req.destroyed) return;
      void (async () => {
        const body = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        const plan = body.kind === 'files' || body.kind === 'optional' ? map.readFiles(body.filePaths, body.fileWindows, body.kind === 'optional')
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
  const close = () => { server.close(); server.closeAllConnections(); };
  signal.addEventListener('abort', close, { once: true });
  try {
    // Listen inside the try so a cancel before 'listening' still closes the bound socket.
    server.listen({ port: 0, host: '127.0.0.1' });
    await once(server, 'listening', { signal });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Freebuff bridge unavailable');
    return await run({ GRUNT_FREEBUFF_BRIDGE_URL: `http://127.0.0.1:${address.port}/`, GRUNT_FREEBUFF_BRIDGE_TOKEN: token, BUN_BE_BUN: '1' });
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
