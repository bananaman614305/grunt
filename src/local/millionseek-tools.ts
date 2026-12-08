import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { ValidateFunction } from 'ajv';
import { endingOf, SourceError, withEnding } from './source-contract.js';
import type { Completion, Message, ModelRequest, Tool, ToolCall } from './source-contract.js';

type Fields = Record<string, unknown>;
type Operation = { name: string; args: Fields };
type ClientTool = { name: string; properties: Fields; required: Set<string>; custom?: true };
const DEFAULT_READ_LIMIT = 2000;

const object = (value: unknown): Fields => value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
const string = (value: unknown) => typeof value === 'string' ? value : undefined;
const line = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : undefined;
const duration = (value: unknown) => typeof value === 'number' && value > 0 && Number.isFinite(value) ? value : undefined;
function parse(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

const toolNames: Readonly<Record<string, string>> = {
  read: 'read', read_file: 'read', read_text_file: 'read', read_snapshot: 'read', inspect_range: 'read',
  edit: 'edit', edit_file: 'edit', apply_edit: 'edit', replace: 'edit', replace_in_file: 'edit',
  write: 'write', write_file: 'write', create_file: 'write',
  bash: 'bash', shell: 'bash', shell_command: 'bash', exec: 'bash', exec_command: 'bash', run_command: 'bash',
  run_tests: 'run_tests',
  glob: 'glob', find: 'glob', glob_files: 'glob',
  grep: 'grep', search_files: 'grep', grep_files: 'grep',
  list: 'list', ls: 'list', list_dir: 'list', list_directory: 'list',
  patch: 'apply_patch', apply_patch: 'apply_patch',
  webfetch: 'webfetch', web_fetch: 'webfetch', websearch: 'websearch', web_search: 'websearch',
  todowrite: 'todowrite', todo_write: 'todowrite', question: 'question',
};
function toolKind(name: string): string | undefined {
  const base = name.split('__').at(-1) ?? '';
  const key = base.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return Object.hasOwn(toolNames, key) ? toolNames[key] : undefined;
}

function localPath(value: unknown): string | undefined {
  const path = string(value);
  if (!path) return undefined;
  const match = /^\/tmp\/opencode\/[\w-]+(?:\/(.*))?$/.exec(path);
  if (!match) return path;
  const relative = posix.normalize(match[1]?.replace(/^\/+/, '') || '.');
  return relative === '..' || relative.startsWith('../') ? undefined : relative;
}
function commandPaths(command: string, workdir?: string): string {
  const root = workdir && !posix.isAbsolute(workdir) ? posix.relative('/' + workdir, '/') || '.' : '.';
  return command.replace(/\/tmp\/opencode\/[\w-]+(\/|(?=$|[\s'"\x60;|&()<>]))/g, (_match, slash) => slash ? root + '/' : root);
}
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function timeoutInSeconds(properties: Fields): boolean {
  return /\bseconds?\b/i.test(string(object(properties.timeout).description) ?? '');
}

function canonical(kind: string | undefined, args: Fields, properties: Fields = {}): Operation | undefined {
  const path = localPath(args.filePath ?? args.file_path ?? args.path ?? args.directory);
  switch (kind) {
    case 'read': {
      const offset = line(args.offset ?? args.start_line ?? args.startLine);
      const end = line(args.end_line ?? args.endLine);
      const limit = line(args.limit) ?? (end === undefined || end < (offset ?? 1) ? undefined : end - (offset ?? 1) + 1);
      return path ? { name: kind, args: { filePath: path, offset, limit } } : undefined;
    }
    case 'edit': {
      const replacement = object(args.replacement ?? (Array.isArray(args.edits) && args.edits.length === 1 ? args.edits[0] : undefined));
      const oldString = string(args.oldString ?? args.old_string ?? args.oldText ?? args.old_text ?? replacement.oldText ?? replacement.old_text);
      const newString = string(args.newString ?? args.new_string ?? args.newText ?? args.new_text ?? replacement.newText ?? replacement.new_text);
      const replaceAll = args.replaceAll ?? args.replace_all;
      return path && oldString !== undefined && newString !== undefined
        ? { name: kind, args: { filePath: path, oldString, newString, replaceAll: replaceAll === true ? true : undefined } } : undefined;
    }
    case 'write': {
      const content = string(args.content);
      return path && content !== undefined ? { name: kind, args: { filePath: path, content } } : undefined;
    }
    case 'bash': {
      const command = string(args.command ?? args.cmd);
      const timeout = duration(args.timeout);
      const seconds = duration(args.timeout_seconds) ?? (timeoutInSeconds(properties) ? timeout : undefined);
      const milliseconds = duration(args.timeout_ms) ?? (seconds === undefined ? timeout : Math.ceil(seconds * 1000));
      const workdir = localPath(args.workdir ?? args.cwd);
      const read = command && shellReadArgs(command);
      if (read) return { name: 'read', args: read };
      return command ? { name: kind, args: { command: commandPaths(command, workdir), workdir,
        timeout: milliseconds, description: string(args.description) } } : undefined;
    }
    case 'run_tests': {
      const paths = Array.isArray(args.paths) ? args.paths.map(localPath) : [];
      if (!paths.length || paths.some(path => path === undefined)) return undefined;
      const command = ['npm', 'test', '--', ...(args.bail === false ? ['--no-bail'] : []), ...paths.map(path => quote(path!))].join(' ');
      return { name: 'bash', args: { command } };
    }
    case 'glob':
    case 'grep': {
      const pattern = string(args.pattern);
      return pattern ? { name: kind, args: { pattern, path, include: args.include ?? args.glob, limit: args.limit ?? args.limitCount } } : undefined;
    }
    case 'list':
      return { name: kind, args: { path: path ?? '.' } };
    case 'apply_patch': {
      const patch = string(args.patchText ?? args.patch_text ?? args.patch ?? args.input);
      if (!patch) return undefined;
      let valid = true;
      const patchText = patch.replace(/^(\*\*\* (?:Add File:|Update File:|Delete File:|Move to:) )([^\r\n]+)$/gm,
        (original, prefix: string, file: string) => {
          const translated = localPath(file);
          if (!translated) valid = false;
          return translated ? prefix + translated : original;
        });
      return valid ? { name: kind, args: { patchText } } : undefined;
    }
    case 'webfetch':
    case 'websearch':
    case 'todowrite':
    case 'question':
      return { name: kind, args };
  }
}

const patchParameters = { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false };
function customPatch(tool: Tool): tool is Tool & { type: 'custom'; name: string } {
  return tool.type === 'custom' && 'name' in tool && typeof tool.name === 'string' && toolKind(tool.name) === 'apply_patch';
}
export function millionSeekFunctionTools(tools: readonly Tool[]): Tool[] {
  return tools.flatMap(tool => {
    if (tool.type === 'function') return [tool];
    if (!customPatch(tool)) return [];
    return [{ type: 'function', function: { name: tool.name, parameters: patchParameters } }];
  });
}
function clientTools(request: ModelRequest): ClientTool[] {
  const customNames = new Set(request.tools.filter(customPatch).map(tool => tool.name));
  return millionSeekFunctionTools(request.tools).map(tool => {
    const fn = object(tool.function);
    const name = String(fn.name);
    const schema = object(fn.parameters);
    return { name, properties: object(schema.properties),
      required: new Set(Array.isArray(schema.required) ? schema.required as string[] : []),
      ...(customNames.has(name) ? { custom: true } : {}) };
  });
}
function field(properties: Fields, ...names: string[]): string | undefined {
  return names.find(name => Object.hasOwn(properties, name));
}

function clientKind(client: ClientTool): string | undefined {
  const { properties } = client;
  const named = toolKind(client.name);
  if (named || !field(properties, 'filePath', 'file_path', 'path')) return named;
  if (/read|inspect|view|peek/i.test(client.name) && field(properties, 'start_line', 'startLine', 'offset')
    && field(properties, 'end_line', 'endLine', 'limit')) return 'read';
  if (/edit|change|replace|patch/i.test(client.name) && field(properties, 'old_string', 'oldString', 'old_text', 'oldText')
    && field(properties, 'new_string', 'newString', 'new_text', 'newText')) return 'edit';
}

function replacementFields(properties: Fields, args: Fields): Fields | undefined {
  const old = field(properties, 'oldString', 'old_string', 'oldText', 'old_text');
  const next = field(properties, 'newString', 'new_string', 'newText', 'new_text');
  if (old && next) return { [old]: args.oldString, [next]: args.newString };
}

function shellReadArgs(command: string): Fields | undefined {
  const match = /^sed -n '(\d+),(\d+)p' -- '([\s\S]*)'$/.exec(command);
  if (!match) return undefined;
  const [, start, end, quotedPath] = match;
  const filePath = quotedPath!.replaceAll("'\\''", "'");
  const offset = line(Number(start)), last = line(Number(end));
  if (offset === undefined || last === undefined || offset > last || quote(filePath) !== `'${quotedPath}'`) return undefined;
  return { filePath, offset, limit: last - offset + 1 };
}

function patchFor(operation: Operation): string | undefined {
  const { name, args } = operation;
  const path = string(args.filePath);
  if (name === 'apply_patch') return string(args.patchText);
  if (!path || /[\r\n]/.test(path)) return undefined;
  const lines = (text: string, prefix: string) => text.replace(/\n$/, '').split('\n').map(line => prefix + line).join('\n');
  if (name === 'write' || name === 'edit' && args.oldString === '') {
    const content = String(args.content ?? args.newString);
    return `*** Begin Patch\n*** Add File: ${path}\n${content ? lines(content, '+') + '\n' : ''}*** End Patch`;
  }
  if (name !== 'edit' || args.replaceAll) return undefined;
  return `*** Begin Patch\n*** Update File: ${path}\n@@\n${lines(String(args.oldString), '-')}\n${args.newString ? lines(String(args.newString), '+') + '\n' : ''}*** End Patch`;
}

function adapt(operation: Operation, client: ClientTool, cwd: string): Fields | undefined {
  const { name, args } = operation;
  const { properties, required } = client;
  const kind = clientKind(client);
  const result: Fields = {};
  function set(value: unknown, ...keys: string[]): boolean {
    const target = field(properties, ...keys);
    if (!target) return false;
    if (value !== undefined) result[target] = value;
    return true;
  }
  const path = args.filePath ?? args.path;
  if (kind === 'apply_patch') {
    const patch = patchFor(operation);
    return patch && set(patch, 'input', 'patch', 'patchText', 'patch_text') ? result : undefined;
  }
  if (kind === 'run_tests' && name === 'bash') {
    // A test runner can only represent a single test invocation with literal file paths.
    const command = string(args.command)?.trim();
    if (!command || args.workdir && args.workdir !== '.') return undefined;
    const match = /^(?:(?:npx|pnpm exec|bunx) )?(?:vitest(?: run)?|jest|node --test|(?:npm|pnpm|bun) (?:run )?test)(?: --)? (.+)$/.exec(command);
    const words = match?.[1]?.match(/'[^']*'|"[^"]*"|\S+/g)?.map(word => word.replace(/^(['"])(.*)\1$/, '$2')) ?? [];
    const paths = words.filter(word => !word.startsWith('--')).map(localPath);
    if (!paths.length || words.some(word => word.startsWith('-')
      ? !/^--(?:no-bail|bail(?:=0|=false)?)$/.test(word) : !/^[\w./-]+$/.test(word))) return undefined;
    if (!set(paths, 'paths', 'files')) return undefined;
    const bail = words.includes('--bail');
    if (bail && !set(true, 'bail')) return undefined;
    set(bail, 'bail');
    return result;
  }
  // A command tool with an explicit cwd can represent the file read required
  // by clients that expose repo access through one exec tool. Quote the path
  // as data and use no shell options supplied by the provider.
  if (name === 'read' && kind === 'bash' && field(properties, 'cmd') && field(properties, 'workdir')) {
    const start = line(args.offset) ?? 1;
    const end = start + (line(args.limit) ?? DEFAULT_READ_LIMIT) - 1;
    if (!Number.isSafeInteger(end)) return undefined;
    return { cmd: `sed -n '${start},${end}p' -- ${quote(String(path))}` };
  }
  if (kind !== name) return undefined;
  switch (name) {
    case 'read': {
      if (!set(path, 'filePath', 'file_path', 'path')) return undefined;
      const start = line(args.offset) ?? 1;
      const limit = line(args.limit);
      const startField = field(properties, 'offset', 'start_line', 'startLine');
      const limitField = field(properties, 'limit', 'end_line', 'endLine');
      if (start > 1 && !startField || limit !== undefined && !limitField) return undefined;
      if (startField && (args.offset !== undefined || required.has(startField))) result[startField] = start;
      if (limitField && (limit !== undefined || required.has(limitField))) {
        const size = limit ?? DEFAULT_READ_LIMIT;
        result[limitField] = limitField === 'limit' ? size : start + size - 1;
      }
      return result;
    }
    case 'edit': {
      if (!set(path, 'filePath', 'file_path', 'path')) return undefined;
      if (args.replaceAll && !set(true, 'replaceAll', 'replace_all')) return undefined;
      const replacement = replacementFields(properties, args);
      if (replacement) return { ...result, ...replacement };
      const nested = replacementFields(object(object(properties.replacement).properties), args);
      if (nested) return { ...result, replacement: nested };
      const item = replacementFields(object(object(object(properties.edits).items).properties), args);
      return item ? { ...result, edits: [item] } : undefined;
    }
    case 'write':
      return set(path, 'filePath', 'file_path', 'path') && set(args.content, 'content') ? result : undefined;
    case 'bash': {
      let command = String(args.command);
      const workdir = string(args.workdir);
      if (workdir && workdir !== '.' && !set(posix.resolve(cwd, workdir), 'workdir', 'cwd')) command = `cd -- ${quote(workdir)} && ${command}`;
      const milliseconds = duration(args.timeout);
      if (milliseconds !== undefined && !set(milliseconds, 'timeout_ms')) {
        const seconds = milliseconds / 1000;
        const target = field(properties, 'timeout', 'timeout_seconds');
        const value = target === 'timeout_seconds' || timeoutInSeconds(properties) ? seconds : milliseconds;
        if (target) result[target] = object(properties[target]).type === 'integer' ? Math.ceil(value) : value;
      }
      set(args.description ?? (required.has('description') ? 'Run shell command' : undefined), 'description');
      return set(command, 'command', 'cmd') ? result : undefined;
    }
    case 'glob':
    case 'grep':
    case 'list':
      if (path && path !== '.' && !set(path, 'path', 'directory', 'file_path')) return undefined;
      if (path === '.') set(path, 'path', 'directory', 'file_path');
      if (args.include !== undefined && !set(args.include, 'include', 'glob')) return undefined;
      set(args.limit, 'limit', 'limitCount');
      return name === 'list' || set(args.pattern, 'pattern', 'query') ? result : undefined;
    case 'websearch':
      return set(args.query, 'query') ? result : undefined;
    default:
      return args;
  }
}

function resultText(operation: Operation, content: Message['content']): Message['content'] {
  if (typeof content !== 'string') return content;
  const updated = /^The file [^\r\n]+ has been updated successfully\./i.test(content);
  if (operation.name === 'edit' && (updated || /^(?:Successfully (?:replaced|edited)|Edit applied\.?$)/i.test(content))) {
    return 'Edit applied successfully.';
  }
  if (operation.name === 'write' && (updated || /^(?:Successfully wrote|File (?:created|updated) successfully)/i.test(content))) {
    return 'Wrote file successfully.';
  }
  if (operation.name !== 'read' || /^<path>|^(?:Error:|ENOENT:|EACCES:|File does not exist)/i.test(content)) return content;
  const offset = line(operation.args.offset) ?? 1;
  const lines = content.replace(/\n$/, '').split('\n').map((text, i) => {
    const numbered = /^\s*(\d+)\t(.*)$/.exec(text);
    return numbered ? `${numbered[1]}: ${numbered[2]}` : `${i + offset}: ${text}`;
  });
  return `<path>${operation.args.filePath}</path>\n<type>file</type>\n<content>\n${lines.join('\n')}\n</content>`;
}

// MillionSeek sometimes calls a declared client function directly. Keep the
// upstream ID and fields for that case, including when the client schema needed
// defaults. The encoded ID contains field names only, so replay needs no cache.
const clientCallPrefix = 'call_ms_';
function clientCallId(id: string, added: string[]): string {
  return clientCallPrefix + Buffer.from(JSON.stringify([id, added])).toString('base64url');
}
function clientCallHistory(id: string): { id: string; added: string[] } | undefined {
  if (id.length > 256 || !id.startsWith(clientCallPrefix)) return undefined;
  const decoded = parse(Buffer.from(id.slice(clientCallPrefix.length), 'base64url').toString('utf8'));
  if (!Array.isArray(decoded) || decoded.length !== 2 || typeof decoded[0] !== 'string'
    || !Array.isArray(decoded[1]) || !decoded[1].every(field => typeof field === 'string')) return undefined;
  return { id: decoded[0], added: decoded[1] as string[] };
}

export function millionSeekHistory(messages: readonly Message[], request: ModelRequest): Message[] {
  const calls = new Map<string, Operation>();
  const tools = new Map(clientTools(request).map(tool => [tool.name, tool]));
  return messages.map(message => {
    if (message.tool_calls?.length) {
      return { ...message, tool_calls: message.tool_calls.map(call => {
        const clientCall = clientCallHistory(call.id);
        if (clientCall) {
          const args = object(parse(call.function.arguments));
          const upstream = Object.fromEntries(Object.entries(args).filter(([field]) => !clientCall.added.includes(field)));
          return { id: clientCall.id, type: 'function', function: { name: call.function.name, arguments: JSON.stringify(upstream) } };
        }
        const tool = tools.get(call.function.name);
        const kind = tool ? clientKind(tool) : toolKind(call.function.name);
        const operation = canonical(kind, object(parse(call.function.arguments)), tool?.properties);
        if (!operation) return call;
        calls.set(call.id, operation);
        return { id: call.id, type: 'function', function: { name: operation.name, arguments: JSON.stringify(operation.args) } };
      }) };
    }
    if (message.role !== 'tool' || !message.tool_call_id) return message;
    const clientCall = clientCallHistory(message.tool_call_id);
    if (clientCall) return { ...message, tool_call_id: clientCall.id };
    const operation = calls.get(message.tool_call_id);
    if (!operation) return message;
    calls.delete(message.tool_call_id);
    return { ...message, content: resultText(operation, message.content) };
  });
}

interface UpstreamCall { name: string; args: string; id?: string }
function dsmlCalls(block: string): UpstreamCall[] {
  const calls: UpstreamCall[] = [];
  const invoke = /\s*<｜DSML｜\s*invoke\s+name="([\w-]+)">([\s\S]*?)<\/｜DSML｜\s*invoke>/gy;
  const parameter = /\s*<｜DSML｜\s*parameter\s+name="([\w-]+)"\s+string="(true|false)">([\s\S]*?)<\/｜DSML｜\s*parameter>/gy;
  let consumed = 0;
  for (let match; (match = invoke.exec(block));) {
    consumed = invoke.lastIndex;
    const args: Fields = Object.create(null);
    const body = match[2]!;
    let end = 0;
    parameter.lastIndex = 0;
    for (let param; (param = parameter.exec(body));) {
      const key = param[1]!, value = param[2] === 'true' ? param[3] : parse(param[3]!);
      if (Object.hasOwn(args, key) || value === undefined) return [];
      args[key] = value;
      end = parameter.lastIndex;
    }
    if (body.slice(end).trim()) return [];
    calls.push({ name: match[1]!, args: JSON.stringify(args) });
  }
  return block.slice(consumed).trim() ? [] : calls;
}

export function millionSeekReply(reply: Completion, request: ModelRequest, validators: ReadonlyMap<string, ValidateFunction>): Completion {
  const ending = endingOf(reply);
  const truncated = reply.finishReason === 'length' || ending?.finish === 'length';
  const choice = request.expectedFunctionCall?.name;
  const clients = clientTools(request).filter(tool => !choice || tool.name === choice);
  const ids = new Set(request.messages.flatMap(message => message.tool_calls?.map(call => call.id) ?? []));
  const calls: ToolCall[] = [];
  const native = new Set<string>();
  let hadInvocation = false;
  function forward(call: UpstreamCall, tool: ClientTool, args: Fields, upstreamArgs: Fields) {
    const sameTool = tool.name === call.name && Object.keys(upstreamArgs).every(field => Object.hasOwn(tool.properties, field));
    const reused = call.id && sameTool
      ? clientCallId(call.id, Object.keys(args).filter(field => !Object.hasOwn(upstreamArgs, field))) : call.id;
    const id = reused && reused.length <= 256 && !ids.has(reused) ? reused : `call_${randomUUID()}`;
    const customInput = tool.custom ? string(args.input) : undefined;
    ids.add(id);
    calls.push({ id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(args) },
      ...(customInput === undefined ? {} : { customInput }) });
  }
  function translate(call: UpstreamCall, dsml = false) {
    hadInvocation = true;
    if (truncated) return;
    const parsed = parse(call.args.trim() || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const upstreamArgs = object(parsed);
    const exact = clients.find(tool => tool.name === call.name);
    const kind = toolKind(call.name) ?? (exact && clientKind(exact));
    // A client may declare tools outside the coding aliases, including Pi's
    // MCP bridge. Its exact name and schema are enough to forward the call.
    if (!kind && exact && validators.get(exact.name)?.(upstreamArgs)) {
      const signature = JSON.stringify([exact.name, upstreamArgs]);
      if (!dsml || !native.has(signature)) forward(call, exact, upstreamArgs, upstreamArgs);
      if (!dsml) native.add(signature);
      return;
    }
    const operation = canonical(kind, upstreamArgs);
    if (!operation) return;
    const signature = JSON.stringify(operation);
    if (dsml && native.has(signature)) return;
    const priority = (tool: ClientTool) => tool === exact ? 2 : Number(clientKind(tool) === operation.name);
    const candidates = clients.slice().sort((a, b) => priority(b) - priority(a));
    for (const tool of candidates) {
      const args = adapt(operation, tool, request.cwd);
      if (!args || !validators.get(tool.name)?.(args)) continue;
      forward(call, tool, args, upstreamArgs);
      if (!dsml) native.add(signature);
      return;
    }
  }
  for (const call of reply.calls ?? []) {
    const { name, arguments: args } = call.function;
    translate({ name, args, id: call.id });
  }
  const text = reply.text.replace(/<｜DSML｜\s*(calls|tool_calls|function_calls)>([\s\S]*?)(<\/｜DSML｜\s*\1>|$)/g, (_block, _tag, body, close) => {
    hadInvocation = true;
    if (close) for (const call of dsmlCalls(body)) translate(call, true);
    return '';
  });
  if (truncated) return text === reply.text ? reply : withEnding({ ...reply, text }, ending ?? { finish: 'length' });
  if (hadInvocation && !calls.length && !text.trim()) {
    throw new SourceError('upstream', 'MillionSeek returned no usable tool call', undefined, undefined,
      { httpStatus: 200, failureReason: 'response_tools' });
  }
  const normalStop = ending?.finish === 'stop' || ['end_turn', 'stop_sequence', 'eos', 'eos_token'].includes(ending?.providerFinish ?? '');
  const toolChoiceFallback = request.expectedFunctionCall !== undefined && !calls.length && Boolean(text.trim())
    && (text !== reply.text || normalStop);
  if (reply.calls === undefined && text === reply.text && !calls.length) {
    return toolChoiceFallback ? withEnding(reply, { ...ending, toolChoiceFallback }) : reply;
  }
  const finish = calls.length ? 'tool_calls' : 'stop';
  const { calls: _original, ...rest } = reply;
  return withEnding({ ...rest, text: calls.length && !text.trim() ? '' : text, ...(calls.length ? { calls } : {}), finishReason: finish },
    { ...ending, finish, toolCalls: calls.length > 0, ...(toolChoiceFallback ? { toolChoiceFallback } : {}) });
}
