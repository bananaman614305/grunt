import { afterEach, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mistralVibeEnvironment, MistralVibe, MISTRAL_VIBE_MODEL, MISTRAL_VIBE_WIRE_MODEL, mistralVibePaths, parseMistralVibeCompletion, readMistralVibeFreePlanReceipt, writeMistralVibeFreePlanReceipt } from './mistral-vibe.js';
import type { ModelRequest } from './source.js';
import { Sources } from './source.js';
import { createLocalApp } from './api.js';
import { DiagnosticsStore } from './diagnostics.js';
import { bundledRegistry } from '../registry.js';
import { MISTRAL_VIBE_API, withVibeToolSession } from './mistral-vibe-tools.js';
const directories: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const receipt = () => ({ version: 1 as const, plan: 'Free' as const, payAsYouGo: false as const, paymentMethodPresent: false as const, purchasedCredits: 0 as const, checkedAt: new Date().toISOString() });
const request = (text = 'hello'): ModelRequest => ({ model: 'mistral-vibe', messages: [{ role: 'user', content: text }], tools: [], cwd: tmpdir(), stream: false });
async function fixture(mode = 'answer', nativeStop = '', options: { mcpToolProxy?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'mistral-vibe-test-')); directories.push(directory);
  const paths = mistralVibePaths(directory); await mkdir(join(paths.home, 'bin'), { recursive: true, mode: 0o700 }); await chmod(paths.home, 0o700);
  await writeFile(join(paths.home, '.env'), 'MISTRAL_API_KEY=synthetic-private-vibe-key\n', { mode: 0o600 }); await writeMistralVibeFreePlanReceipt(directory, receipt());
  const snapshot = join(directory, 'snapshot.json'); vi.stubEnv('MISTRAL_TEST_SNAPSHOT', snapshot); vi.stubEnv('MISTRAL_TEST_MODE', mode);
  vi.stubEnv('MISTRAL_TEST_NATIVE_STOP', nativeStop);
  await writeFile(paths.binary, `#!${process.execPath}\n${String.raw`
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process'),net=require('node:net');
const args=process.argv.slice(2),arg=n=>args[args.indexOf(n)+1],prompt=fs.readFileSync(arg('--prompt-file'),'utf8'),mode=process.env.MISTRAL_TEST_MODE;
const agents=fs.existsSync('AGENTS.md')?fs.readFileSync('AGENTS.md','utf8'):null;
fs.writeFileSync(process.env.MISTRAL_TEST_SNAPSHOT,JSON.stringify({args,prompt,agents,promptMode:fs.statSync(arg('--prompt-file')).mode&511,workdir:process.cwd(),hasShellApiKey:!!process.env.MISTRAL_API_KEY,outputCap:process.env.VIBE_AGENT_MAX_OUTPUT_TOKENS,allowed:JSON.parse(process.env.VIBE_ALLOWED_MODELS),models:process.env.VIBE_MODELS?JSON.parse(process.env.VIBE_MODELS):null,providers:JSON.parse(process.env.VIBE_PROVIDERS),enableMcp:process.env.VIBE_ENABLE_MCP,enableBackgroundProcesses:process.env.VIBE_ENABLE_BACKGROUND_PROCESSES,compaction:JSON.parse(process.env.VIBE_COMPACTION_MODEL)}),{mode:384});
if(mode==='hang'){const child=cp.spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.env.MISTRAL_TEST_SNAPSHOT+'.pid',String(child.pid));setInterval(()=>{},1000);return;}
const alias='zai-glm-5-3-flash',wire='zai-glm-5-3-flash-vibe-free';
async function run() {
let text='hello from GLM';
if(mode==='tools'||mode==='tools-pair'||mode==='tools-length'){
  const rpc=(method,params)=>new Promise((resolve,reject)=>{
    const socket=net.createConnection(arg('--agent-socket'));
    let body='';
    socket.once('error',reject);
    socket.once('connect',()=>socket.write(JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n'));
    socket.on('data',chunk=>body+=chunk);
    socket.once('end',()=>{
      const {result,error}=JSON.parse(body);
      if(error)reject(new Error(error.message));
      else resolve(result);
    });
  });
  const {tools}=await rpc('agent/initialize',{protocolVersion:2});
  if(tools.length!==(mode==='tools'?1:2)||tools.some(tool=>tool.namespace!=='grunt'||tool.modelAccess!=='direct'||!args.includes(tool.name))
    ||!args.includes('--auto-approve'))throw new Error('unexpected Vibe client tools');
  const call=(tool,file)=>rpc('tools/call',{name:tool.namespace+'.'+tool.name,input:{path:file}}).then(result=>result.output);
  if(!process.env.MISTRAL_TEST_NATIVE_STOP||mode==='tools-length'){
    if(mode==='tools-pair'){
      const first=await call(tools[0],'a.ts');
      const second=await call(tools[1],'b.ts');
      text=first+'|'+second;
    }else text=await call(tools[0],'src/example.ts');
  }
}
if(mode==='empty')text='';
const history=[{type:'message',role:'user',generationStatus:'completed',content:[{type:'text',text:prompt}]},{type:'reasoning',text:'private deliberation must not become the answer'},{type:'message',role:'assistant',generationStatus:'completed',content:[{type:'text',text}]}];
if((mode==='tools'&&!process.env.MISTRAL_TEST_NATIVE_STOP)||mode==='tools-length')history.splice(1,0,{type:'effect',id:'effect-1',detail:{kind:'tool',toolName:'grunt.grunt_read_file'},state:{status:'completed',decision:'execute'}});
if(mode==='tools-pair')history.splice(1,0,{type:'effect',id:'effect-1',detail:{kind:'tool',toolName:'grunt.grunt_grunt_alias_0'},state:{status:'completed',decision:'execute'}},{type:'effect',id:'effect-2',detail:{kind:'tool',toolName:'grunt.grunt_read_file'},state:{status:'completed',decision:'execute'}});
if(mode==='native-tool')history.splice(1,0,{type:'effect',detail:{toolName:'bash'}});
const config={active_model:alias,models:{[alias]:{name:mode==='wrong-model'?'mistral-medium-latest':wire,provider:'mistral',max_context_length:262144,auto_compact_threshold:202144}},providers:[{name:'mistral',api_base:mode==='wrong-host'?'https://example.com/v1':JSON.parse(process.env.VIBE_PROVIDERS)[0].api_base}]};
config.compaction_model={name:mode==='paid-compactor'?'mistral-medium-latest':wire,provider:'mistral'};
if(mode==='two-assistant-entries')history.splice(2,0,{type:'message',role:'assistant',generationStatus:'completed',content:[{type:'text',text:'preliminary'}]});
const nativeStop=process.env.MISTRAL_TEST_NATIVE_STOP||(mode==='two-assistant-entries'&&Number(arg('--max-turns'))<2?'turn_limit':'');
const exitCode=nativeStop?3:['quota','policy'].includes(mode)?2:0;
const exported={exit_code:exitCode,outcome:nativeStop||(['quota','policy'].includes(mode)?'infrastructure_failure':'finished'),config,usage:{input_tokens:200843,output_tokens:process.env.VIBE_AGENT_MAX_OUTPUT_TOKENS==='1'?1:26},error:mode==='quota'?{code:'quota_exhausted',message:'private-secret-upstream-error'}:mode==='policy'?{code:'prompt_policy_refused',message:'private-secret-upstream-error'}:null};
fs.mkdirSync(arg('--output-dir'),{recursive:true,mode:448});fs.writeFileSync(path.join(arg('--output-dir'),'export.json'),JSON.stringify(exported),{mode:384});
process.stdout.write(mode==='malformed'?'not json':JSON.stringify(history),()=>process.exit(exitCode));
}
run().catch(()=>process.exit(1));
`}`, { mode: 0o700 });
  return { directory, paths, snapshot, source: new MistralVibe({ directory, timeout: 5000, ...options }) };
}
it('uses only the fixed native Free model, private prompt files, and native usage for large prompts', async () => {
  const f = await fixture(); vi.stubEnv('MISTRAL_API_KEY', 'unrelated-paid-shell-key'); vi.stubEnv('VIBE_COMPACTION_MODEL', '{"name":"mistral-medium-latest","provider":"mistral"}');
  const prompt = ' x'.repeat(210000);
  try {
    expect(await f.source.available()).toBe(true);
    await expect(f.source.complete({ ...request(prompt), maxTokens: 10000 }, AbortSignal.timeout(5000))).resolves.toEqual({ text: 'hello from GLM', inputTokens: 200843, outputTokens: 26 });
    const sent = JSON.parse(await readFile(f.snapshot, 'utf8'));
    expect(sent.prompt).toBe(prompt); expect(sent.args).toContain('--prompt-file'); expect(sent.args).not.toContain(prompt); expect(sent.promptMode).toBe(0o600);
    expect(sent.args.slice(0, 4)).toEqual(['--model', MISTRAL_VIBE_MODEL, '--disabled-tools', '*']);
    expect(sent.compaction.name).toBe(MISTRAL_VIBE_WIRE_MODEL); expect(sent.hasShellApiKey).toBe(false); expect(sent.outputCap).toBe('10000'); expect(sent.allowed).toEqual([MISTRAL_VIBE_WIRE_MODEL]);
    expect(sent.models).toEqual([{ name: MISTRAL_VIBE_WIRE_MODEL, alias: MISTRAL_VIBE_MODEL, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144, thinking: 'high', thinking_levels: ['low', 'high', 'max'] }]);
    expect(sent.providers[0].api_base).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[^/]+\/v1$/); expect(sent.enableMcp).toBe('false');
    expect(dirname(sent.workdir)).toBe(f.paths.home); expect(sent.workdir).not.toBe(f.paths.work);
    expect(sent.agents).toEqual(expect.stringContaining(`Request working directory: ${JSON.stringify(tmpdir())}`));
    expect(sent.args).toContain('--trust');
    await expect(readFile(sent.args[sent.args.indexOf('--prompt-file') + 1])).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await f.source.close(); }
});
it('accepts a finished native answer after a second assistant entry with native tools disabled', async () => {
  const f = await fixture('two-assistant-entries');
  try {
    await expect(f.source.complete(request(), AbortSignal.timeout(5000))).resolves.toMatchObject({ text: 'hello from GLM', outputTokens: 26 });
    const sent = JSON.parse(await readFile(f.snapshot, 'utf8'));
    expect(sent.args[sent.args.indexOf('--max-turns') + 1]).toBe('2');
    expect(sent.args[sent.args.indexOf('--disabled-tools') + 1]).toBe('*');
  } finally { await f.source.close(); }
});

it('stages the request directory and project rules while sending a single-turn user prompt verbatim', async () => {
  const f = await fixture();
  try {
    const rules = '  Preserve the project rules.  \n';
    const messages = [{ role: 'system', content: `Answer concisely\n<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/project/AGENTS.md">\n${rules}\n</project_instructions>\n</project_context>` }, { role: 'developer', content: 'Private developer text' }, { role: 'user', content: '  followup\n' }];
    const cwd = join(f.directory, 'client repository');
    await mkdir(cwd);
    await f.source.complete({ ...request(), cwd, messages }, AbortSignal.timeout(5000));
    const sent = JSON.parse(await readFile(f.snapshot, 'utf8'));
    expect(sent.prompt).toBe('  followup\n');
    expect(sent.agents).toContain(`Request working directory: ${JSON.stringify(cwd)}`);
    expect(sent.agents.endsWith(rules)).toBe(true);
    expect(sent.agents).not.toContain(sent.workdir);
    await expect(readFile(join(cwd, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(sent.args).toContain('--trust');
    expect(sent.args).toContain('--disabled-tools');
  } finally { await f.source.close(); }
});
it('routes plain chat when tool forwarding is disabled and refuses explicit tools and tool history before spawning Vibe', async () => {
  const f = await fixture('answer', '', { mcpToolProxy: false });
  const backup = { id: 'backup', supportsFunctionTools: true, available: async () => true,
    complete: vi.fn(async () => ({ text: 'routed to backup' })) };
  const pool = new Sources([f.source, backup]);
  const app = createLocalApp(pool);
  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
  } } }];
  const call = { id: 'call_1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"README.md"}' } };
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    expect(f.source.supportsFunctionTools).toBe(false);
    expect(await pool.available(f.source)).toBe(true);
    expect(await pool.available(backup)).toBe(true);

    const status = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as { sources: Record<string, unknown>[] };
    expect(status.sources.find(row => row.id === 'mistral-vibe')).toMatchObject({
      routable: true,
      supportsFunctionTools: false,
      toolRoutable: false
    });

    const auto = await send({ model: 'grunt', messages: [{ role: 'user', content: 'Read README.md' }], tools });
    expect(auto.status).toBe(200);
    expect((await auto.json()).choices[0].message.content).toBe('routed to backup');
    expect(backup.complete).toHaveBeenCalledOnce();

    const explicitTools = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Read README.md' }], tools });
    expect(explicitTools.status).toBe(400);
    expect(await explicitTools.json()).toMatchObject({ error: { type: 'invalid_request_error', code: 'refused', message: 'Mistral Vibe supports text only' } });

    await expect(f.source.complete({
      ...request(),
      messages: [
        { role: 'user', content: 'Read README.md' },
        { role: 'assistant', content: '', tool_calls: [call] }
      ]
    }, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_tools' } });

    await expect(f.source.complete({
      ...request(),
      messages: [
        { role: 'user', content: 'Read README.md' },
        { role: 'tool', tool_call_id: call.id, content: 'file contents' }
      ]
    }, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'refused', diagnostics: { failureReason: 'request_tools' } });

    const explicitHistory = await send({
      model: 'mistral-vibe',
      messages: [
        { role: 'user', content: 'Read README.md' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'file contents' }
      ]
    });
    expect(explicitHistory.status).toBe(400);
    expect(await explicitHistory.json()).toMatchObject({ error: { type: 'invalid_request_error', code: 'refused', message: 'Mistral Vibe supports text only' } });

    const autoHistory = await send({
      model: 'grunt',
      messages: [
        { role: 'user', content: 'Read README.md' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'file contents' }
      ]
    });
    expect(autoHistory.status).toBe(200);
    expect((await autoHistory.json()).choices[0].message.content).toBe('routed to backup');
    expect(backup.complete).toHaveBeenCalledTimes(2);

    // None of the tool or tool-history requests spawned the Vibe CLI.
    await expect(readFile(f.snapshot, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    const statusAfterRefusals = await (await app.request('http://127.0.0.1:8788/v1/status')).json() as { sources: Record<string, unknown>[] };
    expect(statusAfterRefusals.sources.find(row => row.id === 'mistral-vibe')).toMatchObject({
      routable: true,
      supportsFunctionTools: false,
      toolRoutable: false
    });

    const plain = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Say hello.' }] });
    expect(plain.status).toBe(200);
    expect((await plain.json()).choices[0].message.content).toBe('hello from GLM');
    const sent = JSON.parse(await readFile(f.snapshot, 'utf8'));
    expect(sent.args.slice(0, 4)).toEqual(['--model', MISTRAL_VIBE_MODEL, '--disabled-tools', '*']);
    expect(sent.enableMcp).toBe('false');
  } finally { await pool.close(); }
});

it('uses MCP through Grunt to return a client tool result without prompt framing when opted in', async () => {
  const f = await fixture('tools', '', { mcpToolProxy: true });
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
  } } }];
  const payload = { ...request('Read the file.'), tools, max_tokens: 20 };
  const pool = new Sources([f.source]);
  const app = createLocalApp(pool);
  const send = (value: ModelRequest) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value)
  });
  try {
    expect(f.source.supportsFunctionTools).toBe(true);
    const first = await send(payload);
    expect(first.status).toBe(200);
    const [call] = (await first.json()).choices[0].message.tool_calls;
    expect(call.function).toEqual({ name: 'read_file', arguments: '{"path":"src/example.ts"}' });
    const next = await send({ ...payload, messages: [...payload.messages, { role: 'assistant', content: '', tool_calls: [call] },
      { role: 'tool', tool_call_id: call.id, content: 'Correlated result.' }] });
    expect(next.status).toBe(200);
    expect((await next.json()).choices[0].message.content).toBe('Correlated result.');
    const sent = JSON.parse(await readFile(f.snapshot, 'utf8'));
    expect(sent.prompt).toBe('Read the file.');
    expect(sent.outputCap).toBe('20');
    expect(sent.enableMcp).toBe('false');
    expect(sent.args).toContain('--agent-socket');
    expect(sent.enableBackgroundProcesses).toBe('false');
    expect(sent.hasShellApiKey).toBe(false);
  } finally { await pool.close(); }
});

it('reports a provider policy refusal and stops before attempting another source', async () => {
  const f = await fixture('policy');
  const backup = { id: 'backup', available: async () => true, complete: vi.fn(async () => ({ text: 'unexpected retry' })) };
  const pool = new Sources([f.source, backup]);
  try {
    await expect(pool.complete({ ...request('My question'), model: 'grunt' }, AbortSignal.timeout(5000)))
      .rejects.toMatchObject({ code: 'refused', replay: 'unsafe' });
    expect(backup.complete).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(f.snapshot, 'utf8')).prompt).toBe('My question');
  } finally { await pool.close(); }
});

it('falls back when a native completion hits the output limit without usable text', async () => {
  const f = await fixture('empty', 'length');
  const backup = { id: 'backup', supportsFunctionTools: true, available: async () => true,
    complete: vi.fn(async () => ({ text: 'usable answer' })) };
  const pool = new Sources([f.source, backup]);
  const payload = { ...request(' word'.repeat(35_000)), model: 'grunt', maxTokens: 4096 };
  try {
    await expect(pool.complete(payload, AbortSignal.timeout(5000))).resolves.toEqual({ text: 'usable answer' });
    expect(backup.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messages: payload.messages }), expect.any(AbortSignal), expect.any(Function), expect.any(Function));
    await expect(pool.complete({ ...payload, model: f.source.id }, AbortSignal.timeout(5000)))
      .rejects.toMatchObject({ code: 'upstream', diagnostics: { failureReason: 'length', httpStatus: 200 } });
    await expect(pool.complete({ ...payload, piSession: true, maxTokens: 1 }, AbortSignal.timeout(5000)))
      .resolves.toMatchObject({ text: '', finishReason: 'length', outputTokens: 1 });
    expect(backup.complete).toHaveBeenCalledOnce();
  } finally { await pool.close(); }
});

it.each([
  ['wrong-model', 'completion_model'], ['malformed', 'response_json'], ['native-tool', 'response_tools'], ['empty', 'response_content']
])('identifies %s failure stages without retaining rejected native content', async (mode, failureReason) => {
  const f = await fixture(mode);
  try {
    const failure = await f.source.complete(request(), AbortSignal.timeout(5000)).catch(error => error);
    expect(failure.diagnostics).toEqual({ transport: 'cli', endpointLabel: 'cli', failureReason });
    expect(JSON.stringify(failure.diagnostics)).not.toContain('unavailable_tool');
    expect(failure.output).toBeUndefined();
  } finally { await f.source.close(); }
});

it.each(['wrong-model', 'wrong-host', 'paid-compactor', 'malformed', 'native-tool', 'empty', 'quota'])('rejects %s without leaking raw native errors or accepting another model', async mode => {
  const f = await fixture(mode);
  try {
    const error = await f.source.complete(request(), AbortSignal.timeout(5000)).catch(error => error);
    expect(error).toBeInstanceOf(Error); expect(error.message).not.toContain('private-secret-upstream-error');
    expect(error.code).toBe(mode === 'quota' ? 'quota' : mode === 'native-tool' ? 'refused' : 'upstream');
  } finally { await f.source.close(); }
});
it.each([
  ['quota', 'turn_limit', 'quota', 'turn_limit'],
  ['answer', 'refusal', 'refused', 'refusal'],
  ['answer', 'private-secret-upstream-error', 'upstream', undefined],
])('records only known exit-3 outcomes for %s / %s', async (mode, stop, code, failureReason) => {
  const f = await fixture(mode, stop);
  try {
    const error = await f.source.complete(request(), AbortSignal.timeout(5000)).catch(error => error);
    expect(error.code).toBe(code);
    expect(error.diagnostics).toEqual({ transport: 'cli', endpointLabel: 'cli', exitCode: 3,
      ...(failureReason ? { failureReason } : {}) });
    expect(error.message).not.toContain('private-secret-upstream-error');
  } finally { await f.source.close(); }
});
it.each(['length', 'token_limit'])('returns the native %s cutoff', async reason => {
  const f = await fixture('answer', reason);
  try {
    await expect(f.source.complete(request(), AbortSignal.timeout(5000))).resolves.toMatchObject({ finishReason: 'length', outputTokens: 26 });
    expect(JSON.parse(await readFile(f.snapshot, 'utf8'))).not.toHaveProperty('outputCap');
  }
  finally { await f.source.close(); }
});
it('requires a fresh Free/no-overage/no-payment receipt and private native authentication', async () => {
  const f = await fixture();
  try {
    await writeFile(f.paths.receipt, JSON.stringify({ ...receipt(), checkedAt: new Date(Date.now() - 31 * 86400000).toISOString() }), { mode: 0o600 });
    expect(await f.source.available()).toBe(false); await expect(f.source.complete(request(), AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'logged_out' });
    await expect(writeMistralVibeFreePlanReceipt(f.directory, { ...receipt(), payAsYouGo: true } as never)).rejects.toMatchObject({ code: 'logged_out' });
    await writeMistralVibeFreePlanReceipt(f.directory, receipt()); await chmod(join(f.paths.home, '.env'), 0o644); expect(await f.source.available()).toBe(false);
    await chmod(join(f.paths.home, '.env'), 0o600); await chmod(f.paths.receipt, 0o644); await expect(readMistralVibeFreePlanReceipt(f.directory)).rejects.toMatchObject({ code: 'logged_out' });
  } finally { await f.source.close(); }
});
it('cancellation and shutdown stop only the owned CLI process group and remove temporary prompts', async () => {
  const f = await fixture('hang'); const controller = new AbortController();
  try {
    const pending = f.source.complete(request(), controller.signal);
    const watched = pending.catch(error => error);
    let pid: number | undefined;
    for (let i = 0; i < 100; i++) { try { pid = Number(await readFile(f.snapshot + '.pid', 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); } }
    expect(pid).toBeGreaterThan(0); controller.abort(new Error('caller cancelled')); expect((await watched).message).toBe('caller cancelled');
    await f.source.close();
    if (process.platform === 'linux' && pid) {
      // The wrapper can exit before Linux finishes delivering the signal to its child.
      await expect.poll(async () => {
        const status = await readFile(`/proc/${pid}/stat`, 'utf8').catch(error => {
          if (error.code === 'ENOENT') return 'gone';
          throw error;
        });
        return status === 'gone' || /^\d+ \(.+\) Z /.test(status);
      }, { timeout: 2000 }).toBe(true);
    }
    const sent = JSON.parse(await readFile(f.snapshot, 'utf8')); await expect(readFile(sent.args[sent.args.indexOf('--prompt-file') + 1])).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await f.source.available()).toBe(false);
  } finally { controller.abort(); await f.source.close(); }
});

it('scrubs case-insensitive native and nested environment overrides before setting private auth', () => {
  vi.stubEnv('vibe_models__zai-glm-5-3-flash__name', 'paid-model'); vi.stubEnv('ViBe_COMPACTION_MODEL__name', 'paid-compactor'); vi.stubEnv('mistral_api_key', 'other-key');
  const env = mistralVibeEnvironment('/private/config');
  expect(env['vibe_models__zai-glm-5-3-flash__name']).toBeUndefined(); expect(env.ViBe_COMPACTION_MODEL__name).toBeUndefined(); expect(env.mistral_api_key).toBeUndefined();
  expect(env.VIBE_HOME).toBe('/private/config/mistral-vibe');
});
it.each(['deadline', 'shutdown'])('classifies %s correctly during a pending native MCP turn', async mode => {
  const f = await fixture('hang'), source = new MistralVibe({ directory: f.directory, timeout: mode === 'deadline' ? 150 : 5000, mcpToolProxy: true });
  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: { type: 'object' } } }];
  try {
    const result = source.complete({ ...request(), tools }, AbortSignal.timeout(5000)).catch(error => error);
    if (mode === 'shutdown') {
      for (let i = 0; i < 100; i++) { try { await readFile(f.snapshot + '.pid'); break; } catch { await new Promise(resolve => setTimeout(resolve, 10)); } }
      await source.close();
    }
    expect((await result).code).toBe(mode === 'deadline' ? 'timeout' : 'cancelled');
  } finally { await source.close(); await f.source.close(); }
});

it('accepts Vibe 3.1.2 MCP discovery, mcp_grunt tool effects, and policy-denied native attempts', () => {
  const exported = {
    exit_code: 0, outcome: 'finished', usage: { input_tokens: 100, output_tokens: 40 },
    config: {
      active_model: MISTRAL_VIBE_MODEL,
      models: { [MISTRAL_VIBE_MODEL]: { name: MISTRAL_VIBE_WIRE_MODEL, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
      compaction_model: { name: MISTRAL_VIBE_WIRE_MODEL, provider: 'mistral' },
      providers: [{ name: 'mistral', api_base: 'https://api.mistral.ai/v1' }]
    }
  };
  const deniedBuiltin = {
    type: 'effect', id: 'effect-denied', detail: { kind: 'file_read', toolName: 'file_system.read_file' },
    state: {
      status: 'failed', decision: 'skip', approvalType: 'never', approvalSource: 'never', outputText: '',
      error: { code: 'tool_denied', message: 'Tool execution denied by approval policy' },
      output: { type: 'failure', content: [], error: { code: 'tool_denied', message: 'Tool execution denied by approval policy' } }
    }
  };
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'Fix bug' }] },
    deniedBuiltin,
    { type: 'effect', id: 'effect-tool-discovery-tc_1', detail: { kind: 'tool', toolName: 'search_tool_functions' }, state: { status: 'completed' } },
    { type: 'effect', id: 'effect-1', detail: { kind: 'tool', toolName: 'mcp_grunt.read_file' }, state: { status: 'completed', decision: 'execute' } },
    { type: 'effect', id: 'effect-2', detail: { kind: 'tool', toolName: 'mcp_grunt.apply_edit' }, state: { status: 'completed', decision: 'execute' } },
    { type: 'message', role: 'assistant', generationStatus: 'completed', outcome: { type: 'committed' }, content: [{ type: 'text', text: 'Verified.' }] }
  ];
  expect(parseMistralVibeCompletion(JSON.stringify(history), exported, ['grunt_read_file', 'grunt_apply_edit']))
    .toEqual({ text: 'Verified.', inputTokens: 100, outputTokens: 40 });
});

it('calls both read-file and read_file in the same Vibe session with collision-free aliases', async () => {
  const f = await fixture('tools-pair', '', { mcpToolProxy: true });
  const params = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
  const tools = ['read-file', 'read_file'].map(name => ({ type: 'function', function: { name, parameters: params } }));
  const payload = { ...request('Read both files.'), tools };
  const pool = new Sources([f.source]);
  const app = createLocalApp(pool);
  const send = (value: ModelRequest) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value)
  });
  try {
    const first = await send(payload);
    expect(first.status).toBe(200);
    const [call1] = (await first.json()).choices[0].message.tool_calls;
    expect(call1.function).toEqual({ name: 'read-file', arguments: '{"path":"a.ts"}' });
    const afterFirst = [...payload.messages, { role: 'assistant', content: '', tool_calls: [call1] },
      { role: 'tool', tool_call_id: call1.id, content: 'hyphenated' }];
    const second = await send({ ...payload, messages: afterFirst });
    expect(second.status).toBe(200);
    const [call2] = (await second.json()).choices[0].message.tool_calls;
    expect(call2.function).toEqual({ name: 'read_file', arguments: '{"path":"b.ts"}' });
    const final = await send({ ...payload, messages: [...afterFirst, { role: 'assistant', content: '', tool_calls: [call2] },
      { role: 'tool', tool_call_id: call2.id, content: 'underscored' }] });
    expect(final.status).toBe(200);
    expect((await final.json()).choices[0].message.content).toBe('hyphenated|underscored');
  } finally { await pool.close(); }
});

it.skipIf(process.platform === 'win32')('sends only client functions and updates native tool choice after a tool result', async () => {
  const first = { type: 'function', function: { name: 'grunt_read_file' } };
  const second = { type: 'function', function: { name: 'grunt_apply_edit' } };
  const builtin = { type: 'function', function: { name: 'bash' } };
  const messages = [{ role: 'tool', tool_call_id: 'call_read', content: 'file contents' }];
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }));
  let selection: { name?: string } | undefined = { name: 'apply_edit' };
  await withVibeToolSession({
    tools: ['read_file', 'apply_edit'].map(name => ({ name, description: name, inputSchema: { type: 'object' } })),
    timeoutMs: 5000,
    expectedTool: () => selection,
    completedToolTurns: () => 1,
    callTool: vi.fn(async () => 'ok')
  }, MISTRAL_VIBE_WIRE_MODEL, AbortSignal.timeout(5000), async (_socket, baseUrl) => {
    for (const expected of [{ name: 'apply_edit' }, {}, undefined]) {
      selection = expected;
      const response = await fetch(`${baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({
        model: MISTRAL_VIBE_WIRE_MODEL, messages, tools: [first, second, builtin]
      }) });
      expect(response.status).toBe(200);
    }
  }, fetcher);
  expect(fetcher.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
    [`${MISTRAL_VIBE_API}/chat/completions`, { model: MISTRAL_VIBE_WIRE_MODEL, messages, tools: [second], tool_choice: 'required' }],
    [`${MISTRAL_VIBE_API}/chat/completions`, { model: MISTRAL_VIBE_WIRE_MODEL, messages, tools: [first, second], tool_choice: 'required' }],
    [`${MISTRAL_VIBE_API}/chat/completions`, { model: MISTRAL_VIBE_WIRE_MODEL, messages, tools: [first, second] }]
  ]);
});

it.each([
  ['executed builtin bash in MCP session', [{ type: 'effect', id: 'effect-1', detail: { kind: 'shell', toolName: 'file_system.bash' }, state: { status: 'completed', decision: 'execute' } }], ['grunt_read_file']],
  ['failed-after-execution builtin in MCP session', [{ type: 'effect', id: 'effect-1', detail: { kind: 'file_read', toolName: 'file_system.read_file' }, state: { status: 'failed', decision: 'execute', approvalType: 'always', approvalSource: 'bypass', outputText: '', error: { code: 'enoent' }, output: { type: 'failure', content: [], error: { code: 'enoent' } } } }], ['grunt_read_file']],
  ['unattested builtin effect in MCP session', [{ type: 'effect', detail: { kind: 'file_read', toolName: 'file_system.read_file' } }], ['grunt_read_file']],
  ['undeclared mcp_grunt tool', [{ type: 'effect', id: 'effect-1', detail: { kind: 'tool', toolName: 'mcp_grunt.bash' }, state: { status: 'completed', decision: 'execute' } }], ['grunt_read_file']],
  ['denied undeclared mcp_grunt tool', [{ type: 'effect', id: 'effect-denied', detail: { kind: 'tool', toolName: 'mcp_grunt.delete_file' }, state: { status: 'failed', decision: 'skip', approvalType: 'never', approvalSource: 'never', outputText: '', error: { code: 'tool_denied' }, output: { type: 'failure', content: [], error: { code: 'tool_denied' } } } }], ['grunt_read_file']],
  ['tool discovery missing id', [{ type: 'effect', detail: { kind: 'tool', toolName: 'search_tool_functions' } }], ['grunt_read_file']],
  ['tool discovery with non-discovery id', [{ type: 'effect', id: 'effect-1', detail: { kind: 'tool', toolName: 'search_tool_functions' } }], ['grunt_read_file']],
  ['tool discovery in plain chat', [{ type: 'effect', id: 'effect-tool-discovery-tc_1', detail: { kind: 'tool', toolName: 'search_tool_functions' } }], []],
  ['denied builtin in plain chat', [{ type: 'effect', id: 'effect-denied', detail: { kind: 'file_read', toolName: 'file_system.read_file' }, state: { status: 'failed', decision: 'skip', approvalType: 'never', approvalSource: 'never', outputText: '', error: { code: 'tool_denied' }, output: { type: 'failure', content: [], error: { code: 'tool_denied' } } } }], []]
])('rejects %s with refused (response_tools)', (_label, effects, mcpTools) => {
  const exported = {
    exit_code: 0, outcome: 'finished', usage: { input_tokens: 100, output_tokens: 20 },
    config: {
      active_model: MISTRAL_VIBE_MODEL,
      models: { [MISTRAL_VIBE_MODEL]: { name: MISTRAL_VIBE_WIRE_MODEL, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
      compaction_model: { name: MISTRAL_VIBE_WIRE_MODEL, provider: 'mistral' },
      providers: [{ name: 'mistral', api_base: 'https://api.mistral.ai/v1' }]
    }
  };
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'hi' }] },
    ...effects,
    { type: 'message', role: 'assistant', generationStatus: 'completed', outcome: { type: 'committed' }, content: [{ type: 'text', text: 'ok' }] }
  ];
  expect(() => parseMistralVibeCompletion(JSON.stringify(history), exported, mcpTools))
    .toThrowError(expect.objectContaining({ code: 'refused', diagnostics: { transport: 'cli', endpointLabel: 'cli', failureReason: 'response_tools' } }));
});

it.each([
  ['initial required cutoff', 'initial', 'required'],
  ['initial named cutoff', 'initial', { type: 'function', function: { name: 'read_file' } }],
  ['resumed required cutoff', 'resumed', 'required'],
  ['resumed named cutoff', 'resumed', { type: 'function', function: { name: 'apply_edit' } }]
] as const)('returns 503 upstream when %s finishes without the forced tool call', async (_label, phase, toolChoice) => {
  const f = await fixture(phase === 'initial' ? 'answer' : 'tools-length', 'length', { mcpToolProxy: true });
  const params = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false };
  const tools = ['read_file', 'apply_edit'].map(name => ({ type: 'function', function: { name, parameters: params } }));
  const pool = new Sources([f.source]);
  const app = createLocalApp(pool);
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    if (phase === 'initial') {
      const response = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Read file.' }], tools, tool_choice: toolChoice });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'upstream', message: expect.stringContaining('CLI did not satisfy tool choice') } });
    } else {
      const first = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Fix file.' }], tools, tool_choice: 'required' });
      expect(first.status).toBe(200);
      const [call] = (await first.json()).choices[0].message.tool_calls;
      const resumed = await send({
        model: 'mistral-vibe',
        tools,
        tool_choice: toolChoice,
        messages: [
          { role: 'user', content: 'Fix file.' },
          { role: 'assistant', content: '', tool_calls: [call] },
          { role: 'tool', tool_call_id: call.id, content: 'partial file' }
        ]
      });
      expect(resumed.status).toBe(503);
      expect(await resumed.json()).toMatchObject({ error: { code: 'upstream', message: expect.stringContaining('CLI did not satisfy tool choice') } });
    }
  } finally { await pool.close(); }
});

it.skipIf(process.platform === 'win32')('Reproduction meter-gap-1: meters per-turn upstream token usage on Mistral Vibe tool turns and text turns without double-counting', async () => {
  const f = await fixture('answer', '', { mcpToolProxy: true });
  const diagDir = await mkdtemp(join(tmpdir(), 'mistral-vibe-diag-')); directories.push(diagDir);
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });
  // Fake Vibe binary that calls the proxy api_base over HTTP before each tool/final turn.
  await writeFile(f.paths.binary, `#!${process.execPath}\n${String.raw`
const fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const args = process.argv.slice(2), arg = n => args[args.indexOf(n) + 1];
const apiBase = JSON.parse(process.env.VIBE_PROVIDERS)[0].api_base;
const alias = 'zai-glm-5-3-flash', wire = 'zai-glm-5-3-flash-vibe-free';
const rpc = (method, params) => new Promise((resolve, reject) => {
  const socket = net.createConnection(arg('--agent-socket'));
  let body = '';
  socket.once('error', reject);
  socket.once('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'));
  socket.on('data', chunk => body += chunk);
  socket.once('end', () => { const { result, error } = JSON.parse(body); if (error) reject(new Error(error.message)); else resolve(result); });
});
async function callModel(messages, tools) {
  const res = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages, tools })
  });
  if (res.status !== 200) throw new Error('upstream ' + res.status);
  await res.text();
}
async function run() {
  const { tools } = await rpc('agent/initialize', { protocolVersion: 2 });
  const wireTools = tools.map(t => ({ type: 'function', function: { name: t.name, parameters: t.inputSchema } }));
  await callModel([{ role: 'user', content: 'Read file' }], wireTools);
  const toolOut = await rpc('tools/call', { name: tools[0].namespace + '.' + tools[0].name, input: { path: 'a.ts' } });
  await callModel([{ role: 'user', content: 'Read file' }, { role: 'tool', content: toolOut.output }], wireTools);
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'Read file' }] },
    { type: 'effect', id: 'effect-1', detail: { kind: 'tool', toolName: 'grunt.grunt_read_file' }, state: { status: 'completed', decision: 'execute' } },
    { type: 'message', role: 'assistant', generationStatus: 'completed', content: [{ type: 'text', text: 'Final: ' + toolOut.output }] }
  ];
  const config = {
    active_model: alias,
    models: { [alias]: { name: wire, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
    compaction_model: { name: wire, provider: 'mistral' },
    providers: [{ name: 'mistral', api_base: apiBase }]
  };
  // Export holds aggregate usage across both turns; per-turn metering must not double-count.
  const exported = { exit_code: 0, outcome: 'finished', config, usage: { input_tokens: 1000, output_tokens: 100 }, error: null };
  fs.mkdirSync(arg('--output-dir'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(arg('--output-dir'), 'export.json'), JSON.stringify(exported), { mode: 0o600 });
  process.stdout.write(JSON.stringify(history), () => process.exit(0));
}
run().catch(() => process.exit(1));
`}`, { mode: 0o700 });

  const realFetch = globalThis.fetch;
  let upstreamCall = 0;
  const seenBodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${MISTRAL_VIBE_API}/chat/completions`) return realFetch(input, init);
    seenBodies.push(JSON.parse(String(init?.body)));
    upstreamCall++;
    const usage = upstreamCall === 1
      ? { prompt_tokens: 400, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 10 } }
      : { prompt_tokens: 600, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 250 }, completion_tokens_details: { reasoning_tokens: 15 } };
    return new Response(`data: {"choices":[],"usage":${JSON.stringify(usage)}}\n\ndata: [DONE]\n\n`, {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    });
  }));

  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
  } } }];
  const pool = new Sources([f.source], { registry: () => bundledRegistry });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool);
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    const first = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Read a.ts' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.usage).toEqual({
      prompt_tokens: 400, completion_tokens: 40, total_tokens: 440,
      prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 10 }
    });
    const [call] = firstJson.choices[0].message.tool_calls;

    const second = await send({
      model: 'mistral-vibe',
      tools,
      messages: [
        { role: 'user', content: 'Read a.ts' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'contents' }
      ]
    });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.choices[0].message.content).toBe('Final: contents');
    expect(secondJson.usage).toEqual({
      prompt_tokens: 600, completion_tokens: 60, total_tokens: 660,
      prompt_tokens_details: { cached_tokens: 250 }, completion_tokens_details: { reasoning_tokens: 15 }
    });

    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(seenBodies[1]).toMatchObject({ stream: true, stream_options: { include_usage: true } });

    const summary = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/summary')).json();
    expect(summary.providers).toEqual([expect.objectContaining({
      source: 'mistral-vibe',
      total: 2,
      succeeded: 2,
      inputTokens: 1000,
      cachedInputTokens: 350,
      outputTokens: 100,
      reasoningTokens: 25,
      unknownInput: 0,
      unknownOutput: 0
    })]);
  } finally {
    vi.unstubAllGlobals();
    await pool.close();
    await store.close();
  }
});

it('falls back to proxy-captured usage when Mistral Vibe export omits native usage', () => {
  const exported = {
    exit_code: 0, outcome: 'finished', usage: null,
    config: {
      active_model: MISTRAL_VIBE_MODEL,
      models: { [MISTRAL_VIBE_MODEL]: { name: MISTRAL_VIBE_WIRE_MODEL, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
      compaction_model: { name: MISTRAL_VIBE_WIRE_MODEL, provider: 'mistral' },
      providers: [{ name: 'mistral', api_base: MISTRAL_VIBE_API }]
    }
  };
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'hi' }] },
    { type: 'message', role: 'assistant', generationStatus: 'completed', content: [{ type: 'text', text: 'ok' }] }
  ];
  expect(parseMistralVibeCompletion(JSON.stringify(history), exported, [], MISTRAL_VIBE_API, { inputTokens: 85, outputTokens: 14, cachedInputTokens: 20, reasoningTokens: 3 }))
    .toEqual({ text: 'ok', inputTokens: 85, outputTokens: 14, cachedInputTokens: 20, reasoningTokens: 3 });
});

it.skipIf(process.platform === 'win32')('routes plain Mistral Vibe text requests through the metering proxy when export.json omits usage', async () => {
  const f = await fixture('answer', '', { mcpToolProxy: true });
  const diagDir = await mkdtemp(join(tmpdir(), 'mistral-vibe-plain-diag-')); directories.push(diagDir);
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });
  await writeFile(f.paths.binary, `#!${process.execPath}\n${String.raw`
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), arg = n => args[args.indexOf(n) + 1];
const apiBase = JSON.parse(process.env.VIBE_PROVIDERS)[0].api_base;
const alias = 'zai-glm-5-3-flash', wire = 'zai-glm-5-3-flash-vibe-free';
(async () => {
  const res = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages: [{ role: 'user', content: 'hi' }] })
  });
  if (res.status !== 200) throw new Error('upstream ' + res.status);
  await res.text();
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'hi' }] },
    { type: 'message', role: 'assistant', generationStatus: 'completed', content: [{ type: 'text', text: 'plain reply' }] }
  ];
  const config = {
    active_model: alias,
    models: { [alias]: { name: wire, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
    compaction_model: { name: wire, provider: 'mistral' },
    providers: [{ name: 'mistral', api_base: apiBase }]
  };
  const exported = { exit_code: 0, outcome: 'finished', config, usage: null, error: null };
  fs.mkdirSync(arg('--output-dir'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(arg('--output-dir'), 'export.json'), JSON.stringify(exported), { mode: 0o600 });
  process.stdout.write(JSON.stringify(history), () => process.exit(0));
})().catch(() => process.exit(1));
`}`, { mode: 0o700 });

  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${MISTRAL_VIBE_API}/chat/completions`) return realFetch(input, init);
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":180,"completion_tokens":24}}\n\ndata: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    });
  }));

  const pool = new Sources([f.source], { registry: () => bundledRegistry });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool);
  try {
    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Say hi' }] })
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      choices: [{ message: { content: 'plain reply' } }],
      usage: { prompt_tokens: 180, completion_tokens: 24, total_tokens: 204 }
    });
    const events = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=50')).json();
    expect(events.events.filter((e: { type: string }) => e.type === 'attempt.finish')).toEqual([
      expect.objectContaining({ source: 'mistral-vibe', inputTokens: 180, outputTokens: 24 })
    ]);
  } finally {
    vi.unstubAllGlobals();
    await pool.close();
    await store.close();
  }
});

it.skipIf(process.platform === 'win32').each(['delta', 'unknown', 'delayed'] as const)(
  'avoids double-counting aggregate export and handles delayed tool usage on Mistral Vibe (%s)', async scenario => {
    const f = await fixture('answer', '', { mcpToolProxy: true });
    const diagDir = await mkdtemp(join(tmpdir(), `mistral-vibe-${scenario}-diag-`)); directories.push(diagDir);
    await chmod(diagDir, 0o700);
    const store = await DiagnosticsStore.open({ directory: diagDir });
    await writeFile(f.paths.binary, `#!${process.execPath}\n${String.raw`
const fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const args = process.argv.slice(2), arg = n => args[args.indexOf(n) + 1];
const apiBase = JSON.parse(process.env.VIBE_PROVIDERS)[0].api_base;
const alias = 'zai-glm-5-3-flash', wire = 'zai-glm-5-3-flash-vibe-free';
const rpc = (method, params) => new Promise((resolve, reject) => {
  const socket = net.createConnection(arg('--agent-socket'));
  let body = '';
  socket.once('error', reject);
  socket.once('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'));
  socket.on('data', chunk => body += chunk);
  socket.once('end', () => { const { result, error } = JSON.parse(body); if (error) reject(new Error(error.message)); else resolve(result); });
});
(async () => {
  const { tools } = await rpc('agent/initialize', { protocolVersion: 2 });
  const wireTools = tools.map(t => ({ type: 'function', function: { name: t.name, parameters: t.inputSchema } }));
  const res1 = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages: [{ role: 'user', content: 'go' }], tools: wireTools })
  });
  const reader1 = res1.body.getReader();
  const firstChunk = await reader1.read();
  if (firstChunk.done) throw new Error('empty stream 1');
  // Trigger tools/call as soon as tool_call chunk arrives, before the delayed usage chunk finishes.
  const drain1 = (async () => { while (!(await reader1.read()).done) {} })();
  const toolOut = await rpc('tools/call', { name: tools[0].namespace + '.' + tools[0].name, input: { path: 'a.ts' } });
  await drain1;
  const res2 = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages: [{ role: 'user', content: 'go' }, { role: 'tool', content: toolOut.output }], tools: wireTools })
  });
  await res2.text();
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'go' }] },
    { type: 'effect', id: 'effect-1', detail: { kind: 'tool', toolName: 'grunt.grunt_read_file' }, state: { status: 'completed', decision: 'execute' } },
    { type: 'message', role: 'assistant', generationStatus: 'completed', content: [{ type: 'text', text: 'done:' + toolOut.output }] }
  ];
  const config = {
    active_model: alias,
    models: { [alias]: { name: wire, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
    compaction_model: { name: wire, provider: 'mistral' },
    providers: [{ name: 'mistral', api_base: apiBase }]
  };
  const exported = { exit_code: 0, outcome: 'finished', config, usage: { input_tokens: 1000, output_tokens: 100 }, error: null };
  fs.mkdirSync(arg('--output-dir'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(arg('--output-dir'), 'export.json'), JSON.stringify(exported), { mode: 0o600 });
  process.stdout.write(JSON.stringify(history), () => process.exit(0));
})().catch(() => process.exit(1));
`}`, { mode: 0o700 });

    const realFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    let callNum = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url !== `${MISTRAL_VIBE_API}/chat/completions`) return realFetch(input, init);
      callNum++;
      if (callNum === 1) {
        if (scenario === 'delayed') {
          return new Response(new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n'));
              setTimeout(() => {
                controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":20}}\n\ndata: [DONE]\n\n'));
                controller.close();
              }, 320);
            }
          }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        const usageChunk = scenario === 'delta'
          ? 'data: {"choices":[],"usage":{"prompt_tokens":400,"completion_tokens":40}}\n\n'
          : '';
        return new Response(`data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n${usageChunk}data: [DONE]\n\n`, {
          status: 200, headers: { 'content-type': 'text/event-stream' }
        });
      }
      const finalUsage = scenario === 'delayed'
        ? 'data: {"choices":[],"usage":{"prompt_tokens":300,"completion_tokens":30}}\n\n'
        : '';
      return new Response(`data: {"choices":[{"delta":{"content":"done"}}]}\n\n${finalUsage}data: [DONE]\n\n`, {
        status: 200, headers: { 'content-type': 'text/event-stream' }
      });
    }));

    const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: {
      type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
    } } }];
    const pool = new Sources([f.source], { registry: () => bundledRegistry });
    pool.setDiagnostics(store);
    const app = createLocalApp(pool);
    const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
    });
    try {
      const first = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'go' }], tools });
      expect(first.status).toBe(200);
      const firstJson = await first.json();
      const [call] = firstJson.choices[0].message.tool_calls;

      const second = await send({
        model: 'mistral-vibe',
        tools,
        messages: [
          { role: 'user', content: 'go' },
          { role: 'assistant', content: '', tool_calls: [call] },
          { role: 'tool', tool_call_id: call.id, content: 'ok' }
        ]
      });
      expect(second.status).toBe(200);
      await second.json();

      const events = await (await app.request('http://127.0.0.1:8788/v1/diagnostics/events?limit=50')).json();
      const finishes = events.events.filter((e: { type: string }) => e.type === 'attempt.finish');
      expect(finishes).toHaveLength(2);
      if (scenario === 'delta') {
        expect(finishes[0]).toMatchObject({ inputTokens: 400, outputTokens: 40 });
        expect(finishes[1]).toMatchObject({ inputTokens: 600, outputTokens: 60 });
      } else if (scenario === 'unknown') {
        expect(finishes[0].inputTokens).toBeUndefined();
        expect(finishes[1].inputTokens).toBeUndefined();
      } else {
        expect(finishes[0]).toMatchObject({ inputTokens: 200, outputTokens: 20 });
        expect(finishes[1]).toMatchObject({ inputTokens: 300, outputTokens: 30 });
      }
    } finally {
      vi.unstubAllGlobals();
      await pool.close();
      await store.close();
    }
  }
);

it.skipIf(process.platform === 'win32')('waits for a delayed second response on the same Vibe tool turn and enforces aggregate output budget when export omits usage', async () => {
  const f = await fixture('answer', '', { mcpToolProxy: true });
  const diagDir = await mkdtemp(join(tmpdir(), 'mistral-vibe-multi-cap-diag-')); directories.push(diagDir);
  await chmod(diagDir, 0o700);
  const store = await DiagnosticsStore.open({ directory: diagDir });
  await writeFile(f.paths.binary, `#!${process.execPath}\n${String.raw`
const fs = require('node:fs'), path = require('node:path'), net = require('node:net');
const args = process.argv.slice(2), arg = n => args[args.indexOf(n) + 1];
const apiBase = JSON.parse(process.env.VIBE_PROVIDERS)[0].api_base;
const alias = 'zai-glm-5-3-flash', wire = 'zai-glm-5-3-flash-vibe-free';
const rpc = (method, params) => new Promise((resolve, reject) => {
  const socket = net.createConnection(arg('--agent-socket'));
  let body = '';
  socket.once('error', reject);
  socket.once('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'));
  socket.on('data', chunk => body += chunk);
  socket.once('end', () => { const { result, error } = JSON.parse(body); if (error) reject(new Error(error.message)); else resolve(result); });
});
(async () => {
  const { tools } = await rpc('agent/initialize', { protocolVersion: 2 });
  const wireTools = tools.map(t => ({ type: 'function', function: { name: t.name, parameters: t.inputSchema } }));
  // First response in turn 1 settles immediately (90/9), second response in turn 1 streams delayed usage (600/60).
  const res1a = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages: [{ role: 'user', content: 'step1a' }], tools: wireTools })
  });
  await res1a.text();
  const res1b = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages: [{ role: 'user', content: 'step1b' }], tools: wireTools })
  });
  const reader1b = res1b.body.getReader();
  await reader1b.read();
  const drain1b = (async () => { while (!(await reader1b.read()).done) {} })();
  const toolOut = await rpc('tools/call', { name: tools[0].namespace + '.' + tools[0].name, input: { path: 'a.ts' } });
  await drain1b;
  const res2 = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: true, messages: [{ role: 'user', content: 'step2' }, { role: 'tool', content: toolOut.output }], tools: wireTools })
  });
  await res2.text();
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: 'go' }] },
    { type: 'effect', id: 'effect-1', detail: { kind: 'tool', toolName: 'grunt.grunt_read_file' }, state: { status: 'completed', decision: 'execute' } },
    { type: 'message', role: 'assistant', generationStatus: 'completed', content: [{ type: 'text', text: 'done:' + toolOut.output }] }
  ];
  const config = {
    active_model: alias,
    models: { [alias]: { name: wire, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
    compaction_model: { name: wire, provider: 'mistral' },
    providers: [{ name: 'mistral', api_base: apiBase }]
  };
  // Export omits usage; budget check must still sum prior tool output (69) + final output (31) = 100 > cap*2 (90).
  const exported = { exit_code: 0, outcome: 'finished', config, usage: null, error: null };
  fs.mkdirSync(arg('--output-dir'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(arg('--output-dir'), 'export.json'), JSON.stringify(exported), { mode: 0o600 });
  process.stdout.write(JSON.stringify(history), () => process.exit(0));
})().catch(() => process.exit(1));
`}`, { mode: 0o700 });

  const realFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  let callNum = 0;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${MISTRAL_VIBE_API}/chat/completions`) return realFetch(input, init);
    callNum++;
    if (callNum === 1) {
      return new Response('data: {"choices":[],"usage":{"prompt_tokens":90,"completion_tokens":9}}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' }
      });
    }
    if (callNum === 2) {
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n'));
          setTimeout(() => {
            controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":600,"completion_tokens":60}}\n\ndata: [DONE]\n\n'));
            controller.close();
          }, 150);
        }
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":31}}\n\ndata: [DONE]\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' }
    });
  }));

  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
  } } }];
  const pool = new Sources([f.source], { registry: () => bundledRegistry });
  pool.setDiagnostics(store);
  const app = createLocalApp(pool);
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    const first = await send({ model: 'mistral-vibe', max_tokens: 45, messages: [{ role: 'user', content: 'go' }], tools });
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.usage).toEqual({ prompt_tokens: 690, completion_tokens: 69, total_tokens: 759 });
    const [call] = firstJson.choices[0].message.tool_calls;

    const second = await send({
      model: 'mistral-vibe',
      max_tokens: 45,
      tools,
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'ok' }
      ]
    });
    expect(second.status).toBe(503);
    expect(await second.json()).toMatchObject({ error: { code: 'upstream', message: expect.stringContaining('aggregate output budget') } });
  } finally {
    vi.unstubAllGlobals();
    await pool.close();
    await store.close();
  }
});

it.skipIf(process.platform === 'win32')('Reproduction cli-history-user-turn-1: replays full multi-turn history ending in a user message on Mistral Vibe tool and plain turns', async () => {
  const f = await fixture('answer', '', { mcpToolProxy: true });
  await writeFile(f.paths.binary, `#!${process.execPath}\n${String.raw`
const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2), arg = n => args[args.indexOf(n) + 1];
const prompt = fs.readFileSync(arg('--prompt-file'), 'utf8');
const apiBase = JSON.parse(process.env.VIBE_PROVIDERS)[0].api_base;
const alias = 'zai-glm-5-3-flash', wire = 'zai-glm-5-3-flash-vibe-free';
(async () => {
  const res = await fetch(apiBase + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: wire, stream: false, messages: [{ role: 'system', content: 'vibe-sys' }, { role: 'user', content: prompt }] })
  });
  if (res.status !== 200) throw new Error('upstream ' + res.status);
  await res.text();
  const history = [
    { type: 'message', role: 'user', generationStatus: 'completed', content: [{ type: 'text', text: prompt }] },
    { type: 'message', role: 'assistant', generationStatus: 'completed', content: [{ type: 'text', text: 'replied' }] }
  ];
  const config = {
    active_model: alias,
    models: { [alias]: { name: wire, provider: 'mistral', max_context_length: 262144, auto_compact_threshold: 202144 } },
    compaction_model: { name: wire, provider: 'mistral' },
    providers: [{ name: 'mistral', api_base: apiBase }]
  };
  const exported = { exit_code: 0, outcome: 'finished', config, usage: { input_tokens: 100, output_tokens: 10 }, error: null };
  fs.mkdirSync(arg('--output-dir'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(arg('--output-dir'), 'export.json'), JSON.stringify(exported), { mode: 0o600 });
  process.stdout.write(JSON.stringify(history), () => process.exit(0));
})().catch(() => process.exit(1));
`}`, { mode: 0o700 });

  const upstreamMessages: unknown[][] = [];
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url !== `${MISTRAL_VIBE_API}/chat/completions`) return realFetch(input, init);
    const body = JSON.parse(String(init?.body)) as { messages: unknown[] };
    upstreamMessages.push(body.messages);
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'replied' } }] });
  }));

  const tools = [{ type: 'function' as const, function: { name: 'read_file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false
  } } }];
  const resumeText = 'Providers are back. Continue where you left off.';
  const multiTurnMessages = [
    { role: 'user', content: 'Check src/app.ts' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'prior_provider_call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/app.ts"}' } }
    ] },
    { role: 'tool', tool_call_id: 'prior_provider_call_1', content: 'export const ok = true;' },
    { role: 'user', content: resumeText }
  ];
  const expectedReplayed = [
    { role: 'system', content: 'vibe-sys' },
    { role: 'user', content: 'Check src/app.ts' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'g00000001', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/app.ts"}' } }
    ] },
    { role: 'tool', tool_call_id: 'g00000001', content: 'export const ok = true;' },
    { role: 'user', content: resumeText }
  ];

  const pool = new Sources([f.source], { registry: () => bundledRegistry });
  const app = createLocalApp(pool);
  const send = (body: Record<string, unknown>) => app.request('http://127.0.0.1:8788/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  try {
    const withTools = await send({ model: 'mistral-vibe', tools, messages: multiTurnMessages });
    expect(withTools.status).toBe(200);
    const plainMulti = await send({ model: 'mistral-vibe', messages: multiTurnMessages });
    expect(plainMulti.status).toBe(200);
    const singleTurn = await send({ model: 'mistral-vibe', messages: [{ role: 'user', content: 'Say hi' }] });
    expect(singleTurn.status).toBe(200);

    expect(upstreamMessages).toEqual([
      expectedReplayed,
      expectedReplayed,
      [{ role: 'system', content: 'vibe-sys' }, { role: 'user', content: 'Say hi' }]
    ]);
  } finally {
    vi.unstubAllGlobals();
    await pool.close();
  }
});
