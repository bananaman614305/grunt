import { mkdtemp, readFile, rm, stat, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FREEBUFF_BINARY, FREEBUFF_PRELUDE, FreebuffToolMap, bunStandaloneModules, prepareFreebuffClient, withFreebuffBridge } from './freebuff-client.js';
import { McpToolProxy } from './mcp-tool-proxy.js';
import type { ModelRequest, Tool } from './source-contract.js';

// The three call sites in Freebuff 0.2.38's bundle, in the order they appear.
const BUNDLE = [
  '#!/usr/bin/env bun', '// @bun',
  'var env={CODEBUFF_CLI_VERSION:"0.2.38"};var rg=gH((J,t)=>{t.exports="/$bunfs/root/rg-1nt2c2vg."});',
  'requestToolCall:async({userInputId:rA,toolName:h$,input:kL,mcpConfig:N$,toolCallId:M_})=>{return M1L({action:{type:"tool-call-request",toolCallId:M_,mcpConfig:N$},overrides:G??{},readPage:1})},',
  'requestFiles:async({filePaths:rA,fileWindows:h$})=>{let kL=(O$)=>X5A({filePaths:O$,fileWindows:h$,override:G?.read_files,fileFilter:S});if(!iA||G?.read_files)return kL(rA);}',
].join('\n');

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

  it('extracts the bundle from the installed binary and patches only the local tool call sites', async () => {
    const root = await mkdtemp(join(tmpdir(), 'freebuff-client-'));
    dirs.push(root);
    const home = join(root, 'home');
    await mkdir(join(home, '.config/manicode'), { recursive: true });
    const rg = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('rg')]);
    await writeFile(join(home, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', BUNDLE], ['/$bunfs/root/rg-1nt2c2vg.', rg]]));
    expect(bunStandaloneModules(await readFile(join(home, FREEBUFF_BINARY))).modules.map(m => m.name)).toEqual(['/$bunfs/root/freebuff', '/$bunfs/root/rg-1nt2c2vg.']);

    const options = { home, pkg: join(root, 'pkg'), visiblePkg: '/sandbox/pkg' };
    const { bundle } = await prepareFreebuffClient(options);
    expect(bundle).toMatch(/^\/sandbox\/pkg\/\.grunt-freebuff-client\/[0-9a-f]{32}\/freebuff\.js$/);
    const hostDir = join(options.pkg, bundle.slice('/sandbox/pkg/'.length, -'/freebuff.js'.length));
    const source = await readFile(join(hostDir, 'freebuff.js'), 'utf8');
    expect(source.startsWith('#!/usr/bin/env bun\n// @bun\n' + FREEBUFF_PRELUDE)).toBe(true);
    expect(source).toContain('overrides:globalThis.__gruntFreebuffBridge?{...G,...globalThis.__gruntFreebuffBridge.tools}:G??{}');
    expect(source).toContain('override:globalThis.__gruntFreebuffBridge?.readFiles??G?.read_files');
    expect(source).toContain('if(!iA||G?.read_files||globalThis.__gruntFreebuffBridge)return kL(rA);');
    expect(source).toContain(`t.exports="${join('/sandbox/pkg', bundle.slice('/sandbox/pkg/'.length, -'/freebuff.js'.length), 'rg-1nt2c2vg.')}"`);
    expect(source).not.toContain('$bunfs');
    expect(await readFile(join(hostDir, 'rg-1nt2c2vg.'))).toEqual(rg);
    expect((await stat(join(hostDir, 'rg-1nt2c2vg.'))).mode & 0o100).toBe(0o100);
    // The same binary reuses its extracted copy.
    expect(await prepareFreebuffClient(options)).toEqual({ bundle });

    await writeFile(join(home, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', BUNDLE.replace('0.2.38', '0.2.39')]]));
    await expect(prepareFreebuffClient(options)).rejects.toThrow('Freebuff 0.2.38 is required for client tool calls');
    await writeFile(join(home, FREEBUFF_BINARY), bunExecutable([['/$bunfs/root/freebuff', BUNDLE.replace('overrides:G??{}', 'overrides:H??{}')]]));
    await expect(prepareFreebuffClient(options)).rejects.toThrow('Freebuff bundle does not match the tool-call patch');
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
            bridge.tools.str_replace!({ path: 'src/count.ts', replacements: [{ oldString: 'length + 1', newString: 'length', allowMultiple: false }] }, { toolCallId: 'fb-1' }),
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
      edit: { path: 'src/count.ts', edits: [{ oldText: 'length + 1', newText: 'length' }] },
      bash: { command: 'cd tests && npx vitest run count.test.ts', timeout: 60 },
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
    const edit = map.tool('str_replace', { path: 'src/count.ts', replacements: [{ oldString: 'a', newString: 'b' }, { oldString: 'c', newString: 'd' }] });
    expect(edit.calls).toEqual([
      { name: 'apply_edit', args: { path: 'src/count.ts', replacement: { old_text: 'a', new_text: 'b' } } },
      { name: 'apply_edit', args: { path: 'src/count.ts', replacement: { old_text: 'c', new_text: 'd' } } },
    ]);
    expect(edit.finish(['Edit applied.', 'Edit applied.'])).toEqual([{ type: 'json', value: { file: 'src/count.ts', message: 'Edit applied.\nEdit applied.' } }]);
    // Without a shell, a command that names test files runs them with the client's test tool.
    expect(map.tool('run_terminal_command', { command: 'npx vitest run tests/zero-based-count.test.ts' }).calls)
      .toEqual([{ name: 'run_tests', args: { paths: ['tests/zero-based-count.test.ts'], bail: false } }]);
    const missing = map.tool('write_file', { path: 'x', content: 'y' });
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
    expect(map.tool('run_terminal_command', { command: 'npm run dev', process_type: 'BACKGROUND' }).calls).toEqual([]);
  });
});
