#!/usr/bin/env node
const testEnv = name => process.env['GRUNT_TEST_' + name];
/* eslint-disable @typescript-eslint/no-require-imports */
// Offline TUI stand-in: accept bracketed paste on the PTY and persist Freebuff's real message shape.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
if (process.argv.includes('doctor')) { setTimeout(() => { process.stdout.write(testEnv('DOCTOR_ERROR') || 'Freebuff doctor: checks passed'); process.exit(0); }, Number(testEnv('DOCTOR_DELAY') || 0)); return; }
const cwd = process.argv.includes('--cwd') ? process.argv[process.argv.indexOf('--cwd') + 1] : process.cwd();
const continued = process.argv[process.argv.indexOf('--continue') + 1];
const chatId = process.argv.includes('--continue') ? continued : crypto.randomUUID();
// Calls the first tool of the MCP server in the project's .agents/mcp.json and returns its text.
async function mcpCall(args) {
  const { url, headers } = JSON.parse(fs.readFileSync(path.join(process.cwd(), '.agents/mcp.json'), 'utf8')).mcpServers.grunt;
  const rpc = async (method, params) => (await (await fetch(url, { method: 'POST',
    headers: { ...headers, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  const { tools } = await rpc('tools/list', {});
  return (await rpc('tools/call', { name: tools[0].name, arguments: args })).content[0].text;
}
let takeover;
let input = '';
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write('\x1b[?2004h');
process.stdin.on('data', async chunk => {
  input += chunk.toString();
  if (takeover && input === '\r') { input = ''; const resume = takeover; takeover = undefined; resume(); return; }
  const end = input.indexOf('\x1b[201~');
  if (end < 0 || !input.slice(end + 6).includes('\r')) return;
  const prompt = input.slice(input.indexOf('\x1b[200~') + 6, end).replaceAll('\r', '\n');
  input = '';
  if (prompt.includes('NEVER_COMPLETE')) return;
  // Another session holds the account: wait for Enter on the take-over prompt.
  if (prompt === 'TAKEOVER') {
    process.stdout.write('\nAnother session is active. Enter: take over\n');
    await new Promise(resolve => { takeover = resolve; });
  }
  const dir = path.join(testEnv('HOME') ?? process.env.HOME, '.config/manicode/projects', path.basename(cwd), 'chats', chatId);
  fs.mkdirSync(dir, { recursive: true });
  if (prompt.startsWith('STARTUP_')) {
    const code = prompt === 'STARTUP_LOGIN' ? 'logged_out' : 'quota';
    fs.writeFileSync(path.join(dir,'log.jsonl'),JSON.stringify({code,message:code === 'logged_out' ? 'Login required' : 'Free hours exhausted'})+'\n');
    return;
  }
  const file = path.join(dir, 'chat-messages.json');
  const messages = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  let reply = (testEnv('UNIQUE') || prompt === 'UNIQUE_REPLY') ? chatId : prompt;
  if (prompt === 'MCP') reply = 'tool said ' + await mcpCall({ path: 'a.txt' });
  if (testEnv('JSON_BRIDGE') && prompt.startsWith('You are answering a tool-calling request')) {
    const payload = JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
    if (!JSON.stringify(payload.messages).includes('Never invent the nonce.')) throw new Error('Skill context was lost');
    const result = payload.messages.filter(m => m.role === 'tool').at(-1);
    reply = JSON.stringify(result ? {version:1,type:'final',text:result.content} : {version:1,type:'calls',calls:[{name:'read',arguments:{path:'nonce.txt'}}]});
  }
  const refused = prompt === 'REFUSE' || prompt === 'REFUSE_WITH_TEXT';
  messages.push({ variant: 'user', content: '', textAttachments: [{content: prompt}] }, { variant: 'ai', content: '', blocks: prompt === 'REFUSE' ? [] : [{ type: 'text', content: reply }], isComplete: true });
  // Freebuff saves a policy refusal as an empty, complete message with a userError.
  if (refused) messages.at(-1).userError = 'Freebuff did not send this message to the model. It breaks the usage policy (Relaying requests for others).';
  if (testEnv('REASONING')) messages.at(-1).blocks.unshift({ type: 'text', content: 'private deliberation' }, { type: 'tool', name: 'read_files' });
  if (prompt === 'REFUSE') fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({status:403, code:'prompt_policy_refused', message:'Freebuff is not a worker for other agents.'}) + '\n');
  if (prompt === 'STREAMED') {
    // The reply is saved part-way, then rewritten complete while the TUI keeps redrawing.
    const last = messages.at(-1);
    Object.assign(last, { blocks: [{ type: 'text', content: 'partial' }], isComplete: false });
    fs.writeFileSync(file, JSON.stringify(messages));
    const redraw = setInterval(() => process.stdout.write('.'), 20);
    setTimeout(() => {
      Object.assign(last, { blocks: [{ type: 'text', content: 'partial' }, { type: 'text', content: 'final answer' }], isComplete: true });
      fs.writeFileSync(file, JSON.stringify(messages));
      setTimeout(() => clearInterval(redraw), 10000);
    }, 400);
    return;
  }
  setTimeout(() => fs.writeFileSync(file, JSON.stringify(messages)), 40);
});
