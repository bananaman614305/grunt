import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FREEBUFF_BINARY,
  FREEBUFF_CLIENT_VERSION,
  FREEBUFF_PRELUDE,
  FreebuffToolMap,
  bunStandaloneModules,
  extractFreebuffChecksum,
  isStrictFreebuffReleaseVersion,
  parseCpuinfoAvx2,
  parseSysctlAvx2,
  prepareFreebuffClient,
  resolveFreebuffTargetKey,
  withFreebuffBridge
} from './freebuff-client.js';
import { McpToolProxy } from './mcp-tool-proxy.js';
import type { ModelRequest, Tool } from './source-contract.js';

// The call sites across all four distinct Freebuff 0.2.39 release bundles
// (linux-x64 / linux-x64-baseline, linux-arm64, darwin-x64 / darwin-x64-baseline, darwin-arm64).
const BUNDLE_VARIANTS = [
  {
    name: 'linux-x64',
    rgName: 'rg-1nt2c2vg.',
    rgMagic: [0x7f, 0x45, 0x4c, 0x46],
    bundle: [
      '#!/usr/bin/env bun', '// @bun',
      'var env={CODEBUFF_CLI_VERSION:"0.2.39",CODEBUFF_CLI_TARGET:"linux-x64"};var rg=gH((J,t)=>{t.exports="/$bunfs/root/rg-1nt2c2vg."});',
      'requestToolCall:async({userInputId:M$,toolName:oA,input:w$,mcpConfig:r$,toolCallId:R$})=>{return M1L({action:{type:"tool-call-request",toolCallId:R$,mcpConfig:r$},overrides:O??{},readPage:1})},',
      'requestFiles:async({filePaths:M$,fileWindows:oA})=>{let w$=(zL)=>dYA({filePaths:zL,fileWindows:oA,override:O?.read_files,fileFilter:g});if(!sA||O?.read_files)return w$(M$);}',
      'requestOptionalFile:async({filePath:M$})=>{let oA=await dYA({filePaths:[M$],override:O?.read_files,fileFilter:g});return oA[M$]}',
    ].join('\n'),
    expected: [
      'overrides:globalThis.__gruntFreebuffBridge?{...O,...globalThis.__gruntFreebuffBridge.tools}:O??{}',
      'override:globalThis.__gruntFreebuffBridge?.readFiles??O?.read_files',
      'if(!sA||O?.read_files||globalThis.__gruntFreebuffBridge)return w$(M$);',
      'requestOptionalFile:async({filePath:M$})=>{let oA=await dYA({filePaths:[M$],override:globalThis.__gruntFreebuffBridge?.readOptional??O?.read_files,'
    ]
  },
  {
    name: 'linux-arm64',
    rgName: 'rg-bkfd568m.',
    rgMagic: [0x7f, 0x45, 0x4c, 0x46],
    bundle: [
      '#!/usr/bin/env bun', '// @bun',
      'var env={CODEBUFF_CLI_VERSION:"0.2.39",CODEBUFF_CLI_TARGET:"linux-arm64"};var rg=gH((J,t)=>{t.exports="/$bunfs/root/rg-bkfd568m."});',
      'requestToolCall:async({userInputId:HT,toolName:r_,input:iT,mcpConfig:tT,toolCallId:aT})=>{return M1L({action:{type:"tool-call-request",toolCallId:aT,mcpConfig:tT},overrides:I??{},readPage:1})},',
      'requestFiles:async({filePaths:HT,fileWindows:r_})=>{let iT=(UA)=>oF_({filePaths:UA,fileWindows:r_,override:I?.read_files,fileFilter:E});if(!s_||I?.read_files)return iT(HT);}',
      'requestOptionalFile:async({filePath:HT})=>{let r_=await oF_({filePaths:[HT],override:I?.read_files,fileFilter:E});return r_[HT]}',
    ].join('\n'),
    expected: [
      'overrides:globalThis.__gruntFreebuffBridge?{...I,...globalThis.__gruntFreebuffBridge.tools}:I??{}',
      'override:globalThis.__gruntFreebuffBridge?.readFiles??I?.read_files',
      'if(!s_||I?.read_files||globalThis.__gruntFreebuffBridge)return iT(HT);',
      'requestOptionalFile:async({filePath:HT})=>{let r_=await oF_({filePaths:[HT],override:globalThis.__gruntFreebuffBridge?.readOptional??I?.read_files,'
    ]
  },
  {
    name: 'darwin-x64',
    rgName: 'rg-xcw2q3fd.',
    rgMagic: [0xcf, 0xfa, 0xed, 0xfe],
    bundle: [
      '#!/usr/bin/env bun', '// @bun',
      'var env={CODEBUFF_CLI_VERSION:"0.2.39",CODEBUFF_CLI_TARGET:"darwin-x64"};var rg=gH((J,t)=>{t.exports="/$bunfs/root/rg-xcw2q3fd."});',
      'requestToolCall:async({userInputId:FL,toolName:tA,input:kL,mcpConfig:rL,toolCallId:ZL})=>{return M1L({action:{type:"tool-call-request",toolCallId:ZL,mcpConfig:rL},overrides:S??{},readPage:1})},',
      'requestFiles:async({filePaths:FL,fileWindows:tA})=>{let kL=(yI)=>wVA({filePaths:yI,fileWindows:tA,override:S?.read_files,fileFilter:C});if(!sA||S?.read_files)return kL(FL);}',
      'requestOptionalFile:async({filePath:FL})=>{let tA=await wVA({filePaths:[FL],override:S?.read_files,fileFilter:C});return tA[FL]}',
    ].join('\n'),
    expected: [
      'overrides:globalThis.__gruntFreebuffBridge?{...S,...globalThis.__gruntFreebuffBridge.tools}:S??{}',
      'override:globalThis.__gruntFreebuffBridge?.readFiles??S?.read_files',
      'if(!sA||S?.read_files||globalThis.__gruntFreebuffBridge)return kL(FL);',
      'requestOptionalFile:async({filePath:FL})=>{let tA=await wVA({filePaths:[FL],override:globalThis.__gruntFreebuffBridge?.readOptional??S?.read_files,'
    ]
  },
  {
    name: 'darwin-arm64',
    rgName: 'rg-87es5scq.',
    rgMagic: [0xcf, 0xfa, 0xed, 0xfe],
    bundle: [
      '#!/usr/bin/env bun', '// @bun',
      'var env={CODEBUFF_CLI_VERSION:"0.2.39",CODEBUFF_CLI_TARGET:"darwin-arm64"};var rg=gH((J,t)=>{t.exports="/$bunfs/root/rg-87es5scq."});',
      'requestToolCall:async({userInputId:$R,toolName:rA,input:mR,mcpConfig:sR,toolCallId:ER})=>{return M1L({action:{type:"tool-call-request",toolCallId:ER,mcpConfig:sR},overrides:S??{},readPage:1})},',
      'requestFiles:async({filePaths:$R,fileWindows:rA})=>{let mR=(b9)=>SLA({filePaths:b9,fileWindows:rA,override:S?.read_files,fileFilter:h});if(!tA||S?.read_files)return mR($R);}',
      'requestOptionalFile:async({filePath:$R})=>{let rA=await SLA({filePaths:[$R],override:S?.read_files,fileFilter:h});return rA[$R]}',
    ].join('\n'),
    expected: [
      'overrides:globalThis.__gruntFreebuffBridge?{...S,...globalThis.__gruntFreebuffBridge.tools}:S??{}',
      'override:globalThis.__gruntFreebuffBridge?.readFiles??S?.read_files',
      'if(!tA||S?.read_files||globalThis.__gruntFreebuffBridge)return mR($R);',
      'requestOptionalFile:async({filePath:$R})=>{let rA=await SLA({filePaths:[$R],override:globalThis.__gruntFreebuffBridge?.readOptional??S?.read_files,'
    ]
  }
] as const;
const BUNDLE = BUNDLE_VARIANTS[0].bundle;

// Lays out modules the way `bun build --compile` appends them to its runtime.
function bunExecutable(files: [string, string | Buffer][]) {
  const strings: Buffer[] = [];
  let offset = 0;
  const put = (value: Buffer) => { strings.push(value); const at = offset; offset += value.length; return at; };
  const records = files.map(([name, contents]) => {
    const nameBytes = Buffer.from(name);
    const body = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
    return [put(nameBytes), nameBytes.length, put(body), body.length];
  });
  const table = Buffer.alloc(records.length * 52);
  records.forEach((fields, index) => fields.forEach((value, field) => table.writeUInt32LE(value, index * 52 + field * 4)));
  const tableOffset = put(table);
  const payload = Buffer.concat(strings);
  const offsets = Buffer.alloc(32);
  offsets.writeBigUInt64LE(BigInt(payload.length), 0);
  offsets.writeUInt32LE(tableOffset, 8);
  offsets.writeUInt32LE(table.length, 12);
  return Buffer.concat([Buffer.from('\x7fELF runtime'), payload, offsets, Buffer.from('\n---- Bun! ----\n')]);
}

const fn = (name: string, properties: Record<string, unknown>, required = Object.keys(properties)): Tool =>
  ({ type: 'function', function: { name, parameters: { type: 'object', properties, required, additionalProperties: false } } });
const str = { type: 'string' };
const num = { type: 'number' };
// Pi 0.85's default coding tools.
const piTools = [
  fn('read', { path: str, offset: num, limit: num }, ['path']),
  fn('bash', { command: str, timeout: { type: 'number', description: 'Timeout in seconds (optional, no default timeout)' } }, ['command']),
  fn('edit', { path: str, edits: { type: 'array', items: { type: 'object', properties: { oldText: str, newText: str }, required: ['oldText', 'newText'] } } }),
  fn('write', { path: str, content: str }),
];
const asEndpointTools = (tools: Tool[]) => tools.map(tool => {
  const f = (tool as { function: { name: string; parameters: Record<string, unknown> } }).function;
  return { name: f.name, description: undefined, inputSchema: f.parameters };
});

describe('Freebuff patched client', () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

  it.each(BUNDLE_VARIANTS)('extracts and patches the pinned $name bundle from pkgDir', async variant => {
    const root = await mkdtemp(join(tmpdir(), `freebuff-client-${variant.name}-`));
    dirs.push(root);
    const pkg = join(root, 'pkg');
    await mkdir(join(pkg, 'bin'), { recursive: true });
    const rg = Buffer.concat([Buffer.from(variant.rgMagic), Buffer.from('rg')]);
    await writeFile(join(pkg, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', variant.bundle], [`/$bunfs/root/${variant.rgName}`, rg]]));
    expect(bunStandaloneModules(await readFile(join(pkg, FREEBUFF_BINARY))).modules.map(m => m.name)).toEqual(['/$bunfs/root/freebuff', `/$bunfs/root/${variant.rgName}`]);

    const options = { pkg, visiblePkg: '/sandbox/pkg' };
    const { bundle } = await prepareFreebuffClient(options);
    expect(bundle).toMatch(/^\/sandbox\/pkg\/\.grunt-freebuff-client\/[0-9a-f]{32}\/freebuff\.js$/);
    const hostDir = join(options.pkg, bundle.slice('/sandbox/pkg/'.length, -'/freebuff.js'.length));
    const source = await readFile(join(hostDir, 'freebuff.js'), 'utf8');
    expect(source.startsWith('#!/usr/bin/env bun\n// @bun\n' + FREEBUFF_PRELUDE)).toBe(true);
    for (const snippet of variant.expected) expect(source).toContain(snippet);
    expect(source).toContain(`t.exports="${join('/sandbox/pkg', bundle.slice('/sandbox/pkg/'.length, -'/freebuff.js'.length), variant.rgName)}"`);
    expect(source).not.toContain('$bunfs');
    expect(await readFile(join(hostDir, variant.rgName))).toEqual(rg);
    expect((await stat(join(hostDir, variant.rgName))).mode & 0o100).toBe(0o100);
    // The same binary reuses its extracted copy.
    expect(await prepareFreebuffClient(options)).toEqual({ bundle });

    await writeFile(join(pkg, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', variant.bundle.replace('0.2.39', '0.2.38')]]));
    await expect(prepareFreebuffClient(options)).rejects.toThrow(`Freebuff ${FREEBUFF_CLIENT_VERSION} is required for client tool calls`);
    await writeFile(join(pkg, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', variant.bundle.replace(/overrides:\w\?\?\{\}/, 'overrides:H??{}')]]));
    await expect(prepareFreebuffClient(options)).rejects.toThrow('Freebuff bundle does not match the tool-call patch');
  });

  it('resolves Freebuff platform targets and validates package binaryChecksums', () => {
    expect(resolveFreebuffTargetKey({ platform: 'linux', arch: 'x64', hasAvx2: true })).toBe('linux-x64');
    expect(resolveFreebuffTargetKey({ platform: 'linux', arch: 'x64', hasAvx2: undefined })).toBe('linux-x64');
    expect(resolveFreebuffTargetKey({ platform: 'linux', arch: 'x64', hasAvx2: false })).toBe('linux-x64-baseline');
    expect(resolveFreebuffTargetKey({ platform: 'linux', arch: 'arm64', hasAvx2: false })).toBe('linux-arm64');
    expect(resolveFreebuffTargetKey({ platform: 'darwin', arch: 'x64', hasAvx2: true })).toBe('darwin-x64');
    expect(resolveFreebuffTargetKey({ platform: 'darwin', arch: 'x64', hasAvx2: false })).toBe('darwin-x64-baseline');
    expect(resolveFreebuffTargetKey({ platform: 'darwin', arch: 'arm64' })).toBe('darwin-arm64');
    expect(resolveFreebuffTargetKey({ platform: 'win32', arch: 'x64' })).toBeUndefined();

    expect(parseCpuinfoAvx2('flags\t\t: fpu vme avx avx2 sse4_2\n')).toBe(true);
    expect(parseCpuinfoAvx2('flags\t\t: fpu vme sse4_2\n')).toBe(false);
    expect(parseCpuinfoAvx2('model name : unknown\n')).toBeUndefined();
    expect(parseSysctlAvx2('1\n')).toBe(true);
    expect(parseSysctlAvx2('0\n')).toBe(false);
    expect(parseSysctlAvx2('')).toBeUndefined();

    expect(isStrictFreebuffReleaseVersion('0.2.39')).toBe(true);
    expect(isStrictFreebuffReleaseVersion('0.2.39-rc.1')).toBe(true);
    expect(isStrictFreebuffReleaseVersion('../0.2.39')).toBe(false);
    expect(isStrictFreebuffReleaseVersion('latest')).toBe(false);

    const sha = 'A'.repeat(64);
    expect(extractFreebuffChecksum({ name: 'freebuff', version: '0.2.39', binaryChecksums: { 'linux-x64': sha } }, '0.2.39', 'linux-x64'))
      .toBe('a'.repeat(64));
    expect(extractFreebuffChecksum({ name: 'freebuff', version: '0.2.38', binaryChecksums: { 'linux-x64': sha } }, '0.2.39', 'linux-x64'))
      .toBeUndefined();
    expect(extractFreebuffChecksum({ name: 'other', version: '0.2.39', binaryChecksums: { 'linux-x64': sha } }, '0.2.39', 'linux-x64'))
      .toBeUndefined();
    expect(extractFreebuffChecksum({ name: 'freebuff', version: '0.2.39', binaryChecksums: { 'linux-x64': 'not-a-sha' } }, '0.2.39', 'linux-x64'))
      .toBeUndefined();
    expect(extractFreebuffChecksum({ name: 'freebuff', version: '0.2.39', binaryChecksums: {} }, '0.2.39', 'linux-x64'))
      .toBeUndefined();
  });

  it('removes a partly extracted bundle when extraction fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'freebuff-client-'));
    dirs.push(root);
    const pkg = join(root, 'pkg');
    await mkdir(join(pkg, 'bin'), { recursive: true });
    // A module named "." resolves to the staging folder itself, so writing it fails.
    await writeFile(join(pkg, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', BUNDLE], ['/$bunfs/root/.', 'asset']]));
    const options = { pkg, visiblePkg: '/sandbox/pkg' };
    await expect(prepareFreebuffClient(options)).rejects.toMatchObject({ code: 'EISDIR' });
    expect(await readdir(join(options.pkg, '.grunt-freebuff-client'))).toEqual([]);
  });

  it('closes its loopback server when cancelled before it starts listening', async () => {
    const servers = () => process.getActiveResourcesInfo().filter(kind => kind === 'TCPServerWrap').length;
    const before = servers();
    const endpoint = { tools: [], expectedTool: () => undefined, callTool: async () => '' } as never;
    const cancel = new AbortController();
    cancel.abort(new Error('cancelled before listening'));
    let ran = false;
    await expect(withFreebuffBridge(endpoint, '/sandbox/work', cancel.signal, async () => { ran = true; })).rejects.toThrow();
    await new Promise(resolve => setImmediate(resolve));
    expect(ran).toBe(false);
    expect(servers()).toBe(before);
  });

  it('turns Freebuff tool calls into Pi tool calls and returns the results to the waiting calls', async () => {
    const proxy = new McpToolProxy();
    const request: ModelRequest = { cwd: '/repo', model: 'freebuff-cli', stream: false, sessionId: 's1', messages: [{ role: 'user', content: 'Fix the count' }], tools: piTools };
    const outputs: unknown[] = [];
    const first = proxy.startNative(request, AbortSignal.timeout(10_000), 5_000, (endpoint, lifetime) =>
      withFreebuffBridge(endpoint, '/sandbox/work', lifetime, async env => {
        // Stands in for the patched bundle: the prelude installs the bridge, then
        // Freebuff issues parallel tool calls through its override hooks.
        const saved = { ...process.env };
        Object.assign(process.env, env);
        try {
          new Function(FREEBUFF_PRELUDE)();
          expect(process.env.GRUNT_FREEBUFF_BRIDGE_TOKEN).toBeUndefined();
          expect(process.env.BUN_BE_BUN).toBeUndefined();
          const bridge = (globalThis as { __gruntFreebuffBridge?: { tools: Record<string, (input: unknown, o: unknown) => Promise<unknown>>; readFiles: (r: unknown) => Promise<unknown> } }).__gruntFreebuffBridge!;
          outputs.push(...await Promise.all([
            bridge.readFiles({ filePaths: ['/sandbox/work/src/count.ts'], fileWindows: { '/sandbox/work/src/count.ts': { offset: 1, limit: 3 } } }),
            // Freebuff sends str_replace as the diff it worked out against the file it read.
            bridge.tools.str_replace!({ type: 'patch', path: 'src/count.ts', content: '@@ -1,1 +1,1 @@\n-export const count = (items) => items.length + 1;\n+export const count = (items) => items.length;\n' }, { toolCallId: 'fb-1' }),
            bridge.tools.run_terminal_command!({ command: 'npx vitest run count.test.ts', cwd: 'tests', process_type: 'SYNC', timeout_seconds: 60 }, { toolCallId: 'fb-2' }),
          ]));
          return { text: 'Fixed.' };
        } finally {
          for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
          delete (globalThis as { __gruntFreebuffBridge?: unknown }).__gruntFreebuffBridge;
        }
      }));
    const turn = await first;
    expect(turn.finishReason).toBe('tool_calls');
    // The three bridge requests arrive in any order; the proxy sends them as one turn.
    expect(Object.fromEntries(turn.calls!.map(call => [call.function.name, JSON.parse(call.function.arguments)]))).toEqual({
      read: { path: 'src/count.ts', offset: 1, limit: 3 },
      edit: { path: 'src/count.ts', edits: [{ oldText: 'export const count = (items) => items.length + 1;\n', newText: 'export const count = (items) => items.length;\n' }] },
      bash: { command: `cd -- tests && bash -c 'npx vitest run count.test.ts'`, timeout: 60 },
    });
    const byTool: Record<string, string> = { read: 'export const count = (items) => items.length + 1;', edit: 'Successfully replaced 1 block(s) in src/count.ts.', bash: 'FAIL\n\nCommand exited with code 1' };
    const results = [byTool.read!, byTool.edit!, byTool.bash!];
    const done = await proxy.resume({ ...request, messages: [...request.messages, { role: 'assistant', content: '', tool_calls: turn.calls },
      ...turn.calls!.map(call => ({ role: 'tool' as const, tool_call_id: call.id, content: byTool[call.function.name]! }))] }, AbortSignal.timeout(10_000));
    expect(done).toEqual({ text: 'Fixed.' });
    expect(outputs).toEqual([
      { '/sandbox/work/src/count.ts': results[0] },
      [{ type: 'json', value: { file: 'src/count.ts', message: results[1] } }],
      [{ type: 'json', value: { command: 'npx vitest run count.test.ts', stdout: results[2], exitCode: 1 } }],
    ]);
    await proxy.close();
  });

  it('fits other client tool shapes and reports tools the client lacks', () => {
    const range = { path: str, start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } };
    const qualifierTools = asEndpointTools([
      fn('read_file', range), fn('read_snapshot', range),
      fn('apply_edit', { path: str, replacement: { type: 'object', properties: { old_text: str, new_text: str }, required: ['old_text', 'new_text'] } }),
      fn('run_tests', { paths: { type: 'array', items: str, minItems: 1 }, bail: { type: 'boolean' } }),
    ]);
    let preferred: string | undefined = 'read_snapshot';
    const map = new FreebuffToolMap(qualifierTools, '/sandbox/work', () => preferred);
    expect(map.readFiles(['src/status.ts'], undefined).calls).toEqual([{ name: 'read_snapshot', args: { path: 'src/status.ts', start_line: 1, end_line: 2000 } }]);
    preferred = undefined;
    expect(map.readFiles(['a.ts'], { 'a.ts': { offset: 10, limit: 5 } }).calls).toEqual([{ name: 'read_file', args: { path: 'a.ts', start_line: 10, end_line: 14 } }]);
    const edit = map.tool('str_replace', { type: 'patch', path: 'src/count.ts', content: '@@ -1,2 +1,2 @@\n a\n-b\n+B\n@@ -9,2 +9,2 @@\n-c\n+C\n d\n\\ No newline at end of file\n' });
    expect(edit.calls).toEqual([
      { name: 'apply_edit', args: { path: 'src/count.ts', replacement: { old_text: 'a\nb\n', new_text: 'a\nB\n' } } },
      { name: 'apply_edit', args: { path: 'src/count.ts', replacement: { old_text: 'c\nd', new_text: 'C\nd' } } },
    ]);
    expect(edit.finish(['Edit applied.', 'Edit applied.'])).toEqual([{ type: 'json', value: { file: 'src/count.ts', message: 'Edit applied.\nEdit applied.' } }]);
    // Without a shell, a command that names test files runs them with the client's test tool.
    expect(map.tool('run_terminal_command', { command: 'npx vitest run tests/zero-based-count.test.ts' }).calls)
      .toEqual([{ name: 'run_tests', args: { paths: ['tests/zero-based-count.test.ts'], bail: false } }]);
    const missing = map.tool('write_file', { type: 'file', path: 'x', content: 'y' });
    expect(missing.calls).toEqual([]);
    expect(missing.finish([])).toEqual([{ type: 'json', value: { errorMessage: 'write_file is unavailable: this client has no tool for it.' } }]);
    expect(map.tool('run_terminal_command', { command: 'ls' }).finish([])).toEqual([{ type: 'json', value: { errorMessage: 'run_terminal_command is unavailable: this client has no tool for it.' } }]);
  });

  it('runs search and listing through the client shell with quoted arguments', () => {
    const map = new FreebuffToolMap(asEndpointTools(piTools), '/sandbox/work');
    expect(map.tool('code_search', { pattern: "it's", flags: '-i -g "*.ts"', cwd: 'src', maxResults: 5 }).calls)
      .toEqual([{ name: 'bash', args: { command: `rg --no-config -n --no-heading --max-count 5 -i -g '*.ts' -e 'it'\\''s' -- src` } }]);
    expect(map.tool('code_search', { pattern: 'x', flags: '-i; rm -rf ~' }).calls).toEqual([]);
    expect(map.tool('glob', { pattern: 'src/**/*.ts', max_results: 20 }).calls).toEqual([{ name: 'bash', args: { command: `rg --no-config --files --glob 'src/**/*.ts' | head -n 20` } }]);
    const list = map.tool('list_directory', { path: '/sandbox/work/src' });
    expect(list.calls).toEqual([{ name: 'bash', args: { command: 'ls -1Ap -- src' } }]);
    expect(list.finish(['./\n../\na.ts\nlib/\n'])).toEqual([{ type: 'json', value: { files: ['a.ts'], directories: ['lib'], path: 'src' } }]);
  });
  it('runs a command, in the foreground or the background, only after its directory change succeeds', async () => {
    const root = await mkdtemp(join(tmpdir(), 'freebuff-shell-'));
    dirs.push(root);
    await mkdir(join(root, 'sub'));
    const map = new FreebuffToolMap(asEndpointTools(piTools), '/sandbox/work');
    const run = (input: Record<string, unknown>) => {
      const command = String(map.tool('run_terminal_command', input).calls[0]!.args.command);
      try { return { code: 0, out: execFileSync('bash', ['-c', command], { cwd: root, env: { ...process.env, TMPDIR: root }, encoding: 'utf8', stdio: 'pipe' }) }; }
      catch (error) { return { code: (error as { status: number }).status, out: String((error as { stdout: string }).stdout) }; }
    };
    expect(run({ command: 'true; pwd', cwd: 'missing' })).toEqual({ code: 1, out: '' });
    expect(run({ command: 'true; pwd', cwd: '/sandbox/work/sub' })).toEqual({ code: 0, out: join(root, 'sub') + '\n' });
    expect(run({ command: 'echo started; pwd', cwd: 'missing', process_type: 'BACKGROUND' })).toEqual({ code: 1, out: '' });

    const background = map.tool('run_terminal_command', { command: `echo "it's up"; pwd`, cwd: 'sub', process_type: 'BACKGROUND' });
    const started = run({ command: `echo "it's up"; pwd`, cwd: 'sub', process_type: 'BACKGROUND' });
    const [part] = background.finish([started.out]) as [{ value: { processId: number; stdoutPath: string; backgroundProcessStatus: string } }];
    expect(part.value).toMatchObject({ command: `echo "it's up"; pwd`, backgroundProcessStatus: 'running', processId: expect.any(Number) });
    expect(part.value.stdoutPath.startsWith(join(root, 'codebuff-process-'))).toBe(true);
    await expect.poll(() => readFile(part.value.stdoutPath, 'utf8'), { timeout: 5000 }).toBe(`it's up\n${join(root, 'sub')}\n`);
  });

  it('applies Freebuff file changes with the client write and edit tools', () => {
    const map = new FreebuffToolMap(asEndpointTools(piTools), '/sandbox/work');
    // Applies edit calls the way Pi does: every oldText unique in the original file, matches separate.
    const apply = (original: string, calls: { args: Record<string, unknown> }[]) => calls.flatMap(call => call.args.edits as { oldText: string; newText: string }[])
      .map(({ oldText, newText }) => {
        expect(original.split(oldText).length).toBe(2);
        return { at: original.indexOf(oldText), oldText, newText };
      }).sort((x, y) => x.at - y.at).reduceRight((text, { at, oldText, newText }, index, all) => {
        expect(at + oldText.length <= (all[index + 1]?.at ?? Infinity)).toBe(true);
        return text.slice(0, at) + newText + text.slice(at + oldText.length);
      }, original);

    expect(map.tool('write_file', { type: 'file', path: '/sandbox/work/new.ts', content: 'x\n' }).calls).toEqual([{ name: 'write', args: { path: 'new.ts', content: 'x\n' } }]);
    // str_replace with allowMultiple arrives as one hunk per replaced occurrence.
    const original = 'let a = 1;\nuse(a);\nkeep();\nkeep();\nkeep();\nkeep();\nlet b = 1;\nuse(a);\n';
    const multiple = map.tool('str_replace', { type: 'patch', path: 'm.ts', content: '@@ -1,3 +1,3 @@\n let a = 1;\n-use(a);\n+use(b);\n keep();\n@@ -6,3 +6,3 @@\n keep();\n let b = 1;\n-use(a);\n+use(b);\n' });
    expect(apply(original, multiple.calls)).toBe(original.replaceAll('use(a)', 'use(b)'));
    // Line endings follow the file.
    expect(apply('a\r\nb\r\n', map.tool('str_replace', { type: 'patch', path: 'w.ts', content: '@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+c\r\n' }).calls)).toBe('a\r\nc\r\n');
    // A file that was empty has nothing to match, so it is written whole.
    expect(map.tool('write_file', { type: 'patch', path: 'e.ts', content: '@@ -0,0 +1,2 @@\n+one\n+two\n' }).calls).toEqual([{ name: 'write', args: { path: 'e.ts', content: 'one\ntwo\n' } }]);
    expect(map.tool('str_replace', { type: 'patch', path: 'x.ts', content: 'not a diff' }).finish([])).toEqual([{ type: 'json', value: { file: 'x.ts', errorMessage: 'Failed to apply patch.', patch: 'not a diff' } }]);
    // Hunks whose text repeats elsewhere in the file land at their own lines.
    const twice = 'function a() {\n  x();\n  return 1;\n}\nfunction b() {\n  x();\n  return 1;\n}\n';
    map.readFiles(['t.ts'], undefined).finish([twice]);
    const second = map.tool('str_replace', { type: 'patch', path: 't.ts', content: '@@ -5,4 +5,4 @@\n function b() {\n   x();\n-  return 1;\n+  return 2;\n }\n' });
    expect(apply(twice, second.calls)).toBe(twice.replace('b() {\n  x();\n  return 1;', 'b() {\n  x();\n  return 2;'));
    map.readFiles(['t.ts'], undefined).finish([twice]);
    const both = map.tool('str_replace', { type: 'patch', path: 't.ts', content: '@@ -1,3 +1,3 @@\n function a() {\n-  x();\n+  y();\n   return 1;\n@@ -6,3 +6,3 @@\n-  x();\n+  z();\n   return 1;\n }\n' });
    expect(apply(twice, both.calls)).toBe(twice.replace('  x();', '  y();').replace('  x();', '  z();'));
    // An LF diff fits a CRLF file line by line; the replacement keeps CRLF.
    const crlf = 'keep();\r\nx();\r\nkeep();\r\nx();\r\n';
    map.readFiles(['c.ts'], undefined).finish([crlf]);
    expect(apply(crlf, map.tool('str_replace', { type: 'patch', path: 'c.ts', content: '@@ -3,2 +3,2 @@\n keep();\n-x();\n+y();\n' }).calls)).toBe('keep();\r\nx();\r\nkeep();\r\ny();\r\n');
    map.readFiles(['c.ts'], undefined).finish([crlf]);
    expect(map.tool('str_replace', { type: 'patch', path: 'c.ts', content: '@@ -1,1 +1,1 @@\n-x();\n+y();\n' }).calls).toEqual([]);
    // A section marked as the end of the file matches a last line that ends with a newline, and keeps it.
    map.readFiles(['e.py'], undefined).finish(['a\nb\na\nb\n']);
    expect(apply('a\nb\na\nb\n', map.tool('apply_patch', { operation: { type: 'update_file', path: 'e.py', diff: '@@\n a\n-b\n+c\n*** End of File\n' } }).calls)).toBe('a\nb\na\nc\n');
    // Text that is not at the stated line is refused, even though it occurs on another line.
    map.readFiles(['t.ts'], undefined).finish([twice]);
    const misplaced = map.tool('str_replace', { type: 'patch', path: 't.ts', content: '@@ -3,1 +3,1 @@\n-  x();\n+  w();\n' });
    expect(misplaced.calls).toEqual([]);
    expect(misplaced.finish([])).toEqual([{ type: 'json', value: { file: 't.ts', errorMessage: 'Failed to apply patch: the file does not have the expected text at line 3.', patch: '@@ -3,1 +3,1 @@\n-  x();\n+  w();\n' } }]);
    const repeated = 'x\nx\nx\n';
    map.readFiles(['r.ts'], undefined).finish([repeated]);
    expect(apply(repeated, map.tool('apply_patch', { operation: { type: 'update_file', path: 'r.ts', diff: '@@\n x\n-x\n+y\n' } }).calls)).toBe('x\ny\nx\n');

    const create = map.tool('apply_patch', { operation: { type: 'create_file', path: 'hello.txt', diff: '@@\n+Hello\n+world\n' } });
    expect(create.calls).toEqual([{ name: 'write', args: { path: 'hello.txt', content: 'Hello\nworld' } }]);
    expect(create.finish(['Wrote hello.txt'])).toEqual([{ type: 'json', value: { message: 'Wrote hello.txt', applied: [{ file: 'hello.txt', action: 'add' }] } }]);
    const fib = 'def fib(n):\n    if n <= 1:\n        return n\n    return fib(n-1) + fib(n-2)\n';
    const update = map.tool('apply_patch', { operation: { type: 'update_file', path: 'lib/fib.py', diff: '```diff\n@@\n-def fib(n):\n+def fibonacci(n):\n     if n <= 1:\n         return n\n-    return fib(n-1) + fib(n-2)\n+    return fibonacci(n-1) + fibonacci(n-2)\n```' } });
    expect(apply(fib, update.calls)).toBe(fib.replaceAll('fib(', 'fibonacci('));
    // A reply counts as success only when it acknowledges one.
    for (const reply of ['ok', 'Successfully replaced 2 block(s) in lib/fib.py.', 'Successfully wrote 12 bytes to lib/fib.py']) {
      expect(update.finish([reply])).toEqual([{ type: 'json', value: { message: reply, applied: [{ file: 'lib/fib.py', action: 'update' }] } }]);
    }
    expect(update.finish([''])).toEqual([{ type: 'json', value: { errorMessage: 'Failed to update lib/fib.py' } }]);
    expect(update.finish(['Patch was not applied.'])).toEqual([{ type: 'json', value: { errorMessage: 'Patch was not applied.' } }]);
    // A failed client edit is reported as failed, not applied.
    expect(update.finish(['Could not find edits[0] in lib/fib.py.'])).toEqual([{ type: 'json', value: { errorMessage: 'Could not find edits[0] in lib/fib.py.' } }]);
    // Header lines are only the file header; "+++beta" in the body adds "++beta".
    expect(map.tool('apply_patch', { operation: { type: 'create_file', path: 'p.txt', diff: '--- /dev/null\n+++ b/p.txt\n@@\n+alpha\n+++beta\n' } }).calls)
      .toEqual([{ name: 'write', args: { path: 'p.txt', content: 'alpha\n++beta' } }]);
    const remove = map.tool('apply_patch', { operation: { type: 'delete_file', path: "old file's.txt" } });
    const command = String(remove.calls[0]!.args.command);
    expect(command).toMatch(/^rm -- 'old file'\\''s\.txt' && printf '%s\\n' grunt-deleted-[0-9a-f]{16}$/);
    expect(remove.finish([`${command.split(' ').at(-1)}\n`])).toEqual([{ type: 'json', value: { message: "Deleted old file's.txt", applied: [{ file: "old file's.txt", action: 'delete' }] } }]);
    const absent = "rm: cannot remove 'old file's.txt': No such file or directory\n\nCommand exited with code 1";
    expect(remove.finish([absent])).toEqual([{ type: 'json', value: { errorMessage: absent } }]);
    expect(map.tool('apply_patch', { operation: { type: 'update_file', path: 'a', diff: '@@\n+only added\n' } }).finish([]))
      .toEqual([{ type: 'json', value: { errorMessage: 'Each update hunk needs context or removed lines to locate it.' } }]);

    // A missing file reads as null, the way Freebuff's own reader reports it.
    expect(map.readFiles(['a.ts', 'b.ts'], undefined).finish(["ENOENT: no such file or directory, access '/repo/a.ts'", 'b'])).toEqual({ 'a.ts': null, 'b.ts': 'b' });
    // The read before a change reuses a whole file the client already returned, until the client changes files.
    expect(map.readFiles(['/sandbox/work/b.ts', 'c.ts'], undefined, true).calls).toEqual([{ name: 'read', args: { path: 'c.ts' } }]);
    expect(map.readFiles(['b.ts', 'a.ts'], undefined, true)).toMatchObject({ calls: [] });
    expect(map.readFiles(['b.ts', 'a.ts'], undefined, true).finish([])).toEqual({ 'b.ts': 'b', 'a.ts': null });
    map.tool('str_replace', { type: 'patch', path: 'b.ts', content: '@@ -1 +1 @@\n-b\n+c\n' });
    expect(map.readFiles(['b.ts', 'a.ts'], undefined, true).calls).toEqual([{ name: 'read', args: { path: 'b.ts' } }]);
    map.tool('run_terminal_command', { command: 'touch a.ts' });
    expect(map.readFiles(['a.ts'], undefined, true).calls).toEqual([{ name: 'read', args: { path: 'a.ts' } }]);
  });
});
