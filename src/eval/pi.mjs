import { spawn } from 'node:child_process';
import { access, cp, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

const defaultPort = /^\d+$/.test(process.env.GRUNT_PORT ?? '') && Number(process.env.GRUNT_PORT) >= 1 && Number(process.env.GRUNT_PORT) <= 65535
  ? process.env.GRUNT_PORT
  : '8788';
export const daemon = `http://127.0.0.1:${defaultPort}`;
export const pi = process.env.GRUNT_EVAL_PI ?? 'pi';
export const managedPiEnv = Object.fromEntries([
  'GRUNT_PI_CONTEXT_PRUNER',
  'GRUNT_PI_RECEIPTS',
  'GRUNT_PI_OUTLINE_HASHLINE',
].map(name => [name, process.env[name]]).filter(([, value]) => value === '0' || value === '1'));
const retryMs = 30_000;
const continuation = 'Continue the assigned task using the work already in this checkout. Finish any remaining changes and run relevant local checks.';
const checkInstruction = 'Use --maxWorkers=2 if running Vitest.';

export async function preparePi(profile, directory, arm, caller) {
  const agent = join(directory, 'agent');
  const home = join(directory, 'home');
  await mkdir(agent);
  await mkdir(home);
  const installed = JSON.parse(await readFile(join(profile, 'models.json'), 'utf8')).providers?.grunt;
  const model = installed?.models?.find(model => model.id === 'grunt');
  if (!model) throw new Error('The installed Pi profile has no grunt/grunt model');
  const models = { providers: { grunt: {
    api: installed.api,
    apiKey: 'grunt-local',
    baseUrl: daemon + '/v1',
    headers: { 'x-grunt-caller': caller },
    models: [{
      id: model.id, name: model.name, reasoning: model.reasoning, input: model.input,
      cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens, compat: model.compat,
    }],
  } } };
  await writeFile(join(agent, 'models.json'), JSON.stringify(models));

  if (arm === 'managed') {
    const settings = JSON.parse(await readFile(join(profile, 'settings.json'), 'utf8'));
    await writeFile(join(agent, 'settings.json'), JSON.stringify({ compaction: settings.compaction, retry: settings.retry }));
    const extensions = join(profile, 'extensions');
    const entries = (await readdir(extensions)).filter(name => name.startsWith('grunt-'));
    if (!entries.some(name => /\.[cm]?js$/.test(name))) throw new Error('The installed Pi profile has no managed Grunt extensions');
    const target = join(agent, 'extensions');
    await mkdir(target);
    for (const name of entries) await cp(join(extensions, name), join(target, name), { recursive: true, dereference: true });
  }

  // The managed audit reads Grunt's native config. Keep Pi's tools and
  // session history in their own home without copying the installed credentials.
  const gruntConfig = process.env.GRUNT_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'grunt');
  const env = {
    HOME: home, PATH: process.env.PATH, LANG: process.env.LANG ?? 'C.UTF-8',
    PI_CODING_AGENT_DIR: agent, GIT_TERMINAL_PROMPT: '0',
    VITEST_MAX_THREADS: '2', VITEST_MAX_FORKS: '2',
    ...(arm === 'managed' ? { GRUNT_CONFIG_DIR: gruntConfig } : {}),
    ...(process.env.OPENBW_MPQ_DIR ? { OPENBW_MPQ_DIR: process.env.OPENBW_MPQ_DIR } : {}),
  };
  return { env, sessionId: randomUUID(), sessionDir: join(directory, 'sessions') };
}

function startPi(cwd, arm, profile, signal, onToolEnd) {
  const { env, sessionId, sessionDir } = profile;
  const args = [
    '--offline', '--no-approve', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-context-files', '--provider', 'grunt', '--model', 'grunt', '--mode', 'rpc',
    '--session-id', sessionId, '--session-dir', sessionDir,
    ...(arm === 'vanilla' ? ['--no-extensions'] : []),
  ];
  const child = spawn(pi, args, {
    cwd, env: arm === 'managed' ? { ...env, ...managedPiEnv } : env,
    detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  const closed = new Promise(resolve => {
    child.once('error', error => resolve({ error }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stdin.on('error', () => {});
  const send = (type, data = {}) => child.stdin.write(JSON.stringify({ id: type, type, ...data }) + '\n');
  const read = async (accept, deadline = signal) => {
    const stop = () => output.close();
    deadline.addEventListener('abort', stop, { once: true });
    try {
      deadline.throwIfAborted();
      for (;;) {
        const { value, done } = await lines.next();
        if (done) break;
        let event;
        try { event = JSON.parse(value); } catch { continue; }
        if (event.type === 'tool_execution_end') onToolEnd();
        if (accept(event)) return event;
      }
      deadline.throwIfAborted();
      const { error, code, signal: exitSignal } = await closed;
      throw error ?? new Error(`Pi exited (${code ?? exitSignal})`);
    } finally {
      deadline.removeEventListener('abort', stop);
    }
  };
  const killGroup = signal => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  return {
    async state() {
      send('get_state');
      const response = await read(event => event.id === 'get_state', AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      if (!response.success || response.data.sessionId !== sessionId || response.data.model?.provider !== 'grunt'
        || response.data.model?.id !== 'grunt' || response.data.model?.baseUrl !== daemon + '/v1') {
        throw new Error('Pi did not start with the requested Grunt model and session');
      }
      return response.data;
    },
    async prompt(message) {
      send('prompt', { message });
      const reply = await read(event => event.id === 'prompt');
      if (!reply.success) throw new Error('Pi rejected the prompt');
      if (reply.data?.disposition !== 'handled') await read(event => event.type === 'agent_settled');
    },
    async close() {
      child.stdin.end();
      killGroup('SIGTERM');
      await Promise.race([closed, sleep(1_000, undefined, { ref: false })]);
      killGroup('SIGKILL');
      await closed;
      output.close();
    },
  };
}

export async function runArm({ task, arm, profile, cwd, signal, grade, started }) {
  const toolMinutes = new Set();
  const onToolEnd = () => toolMinutes.add(Math.floor((performance.now() - started) / 60_000));
  let client;
  let prompts = 0;
  let restarts = 0;
  let failures = 0;
  let passed = false;
  try {
    while (!signal.aborted && !passed) {
      const nextPromptAt = performance.now() + retryMs;
      try {
        let state;
        if (!client) {
          client = startPi(cwd, arm, profile, signal, onToolEnd);
          state = await client.state();
          if (state.messageCount > 0 && state.sessionFile) await access(state.sessionFile);
        }
        const message = prompts === 0 || state?.messageCount === 0 ? task.prompt : continuation;
        prompts++;
        await client.prompt(message + ' ' + checkInstruction);
        failures = 0;
      } catch (error) {
        await client?.close();
        client = undefined;
        if (signal.aborted) break;
        if (++failures === 2 && prompts === 0) throw error;
        restarts++;
      }
      if (!signal.aborted) passed = await grade();
      if (!passed && !signal.aborted) {
        await sleep(Math.max(0, nextPromptAt - performance.now()), undefined, { signal }).catch(error => {
          if (!signal.aborted) throw error;
        });
      }
    }
  } finally {
    await client?.close();
  }
  const wallMs = Math.min(performance.now() - started, task.minutes * 60_000);
  if (!passed) passed = await grade();
  const fullMinutes = Math.floor(wallMs / 60_000);
  const busy = [...toolMinutes].filter(minute => minute < fullMinutes).length;
  return { passed, wallMs, stuckMinutes: fullMinutes - busy, prompts, restarts };
}
