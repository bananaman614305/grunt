import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { setupFailureReason } from './setup-failure.js';
import { SourceError } from './source-contract.js';
import { defaultHasCommand, missingBinaryMessage } from './dependency-hints.js';
import { combine, configurePi, objectOrEmpty, piProfilePath } from './pi-setup.js';
import { writeAtomicPrivateFileUnlocked } from './private-read.js';
import { killProcessGroup } from './process-utils.js';
export { PI_WORKING_CONTEXT_TOKENS, PI_MIN_WORKING_CONTEXT_TOKENS, PI_COMPACTION_MODEL_OVERRIDE, PI_DEFAULT_RETRY_SETTINGS,
  PI_MAX_OUTPUT_TOKENS, PI_MODEL_COMPAT, PI_SESSION_EXTENSION_FILE, PI_SESSION_EXTENSION_MAX_BYTES,
  getPiSessionExtensionSource, configurePi, migrateManagedPiWorkingContext } from './pi-setup.js';

export async function writeConfig(path: string, text: string, mode = 0o600) {
  let old: Buffer | undefined;
  try { old = await readFile(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (old?.toString('utf8') === text) return { changed: false } as const;
  let backup: string | undefined;
  if (old !== undefined) {
    backup = `${path}.grunt-backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}`;
    await writeFile(backup, old, { mode: 0o600, flag: 'wx' });
  }
  await writeAtomicPrivateFileUnlocked(path, text, { mode });
  return { changed: true, backup } as const;
}
type Change = { changed: boolean; backup?: string | undefined };
async function readJson(path: string, what: string) {
  try { return objectOrEmpty(JSON.parse(await readFile(path, 'utf8')), what); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Cannot read ${what}; repair it before retrying setup. Run: npx usegrunt setup`, { cause: error });
  }
}

// Codex layers $CODEX_HOME/<name>.config.toml over config.toml for `codex --profile <name>`,
// so grunt gets its own file and the user's config.toml is never edited. Native subagents
// (spawn_agent) inherit the session's model, so `codex --profile grunt` puts them on grunt too.
export const codexProfilePath = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'grunt.config.toml');
export async function launchCodex(args: string[]): Promise<number> {
  let directory = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '--cd' || arg === '-C') {
      const next = args[++i];
      if (!next) throw new Error(arg + ' requires a directory');
      directory = next;
    } else if (arg.startsWith('--cd=')) directory = arg.slice('--cd='.length);
    else if (arg.startsWith('-C') && arg.length > 2) directory = arg.slice(2).replace(/^=/, '');
  }
  const cwd = await realpath(directory);
  const child = spawn('codex', ['--profile', 'grunt', '-c',
    'model_providers.grunt.env_http_headers={"x-grunt-cwd"="GRUNT_CODEX_CWD"}', ...args],
  { stdio: 'inherit', env: { ...process.env, GRUNT_CODEX_CWD: cwd } });
  return new Promise((done, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => done(code ?? (signal === 'SIGINT' ? 130 : 1)));
  });
}
export async function configureCodex(port = 8788): Promise<Change> {
  const profile = `# Written by usegrunt setup for \`codex --profile grunt\`. Your config.toml is unchanged.
model = "grunt"
model_provider = "grunt"
# Codex's hosted web_search tool is not supported by grunt; leaving it on makes every request fail.
web_search = "disabled"

[model_providers.grunt]
name = "grunt"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
http_headers = { "x-grunt-cwd-source" = "codex-hook" }
# Grunt manages provider failover itself; disable client retries so global exhaustion stops immediately.
request_max_retries = 0

# Codex runs this hook in the effective checkout, including after --cd.
[[hooks.UserPromptSubmit]]
hooks = [{ type = "command", command = ${JSON.stringify(`node -p "'grunt-codex-cwd=' + Buffer.from(process.cwd()).toString('base64url')"`)} }]
`;
  const path = codexProfilePath();
  try {
    // Codex appends hook trust decisions to its active profile.
    const old = await readFile(path, 'utf8');
    const updated = old.replace(/^base_url = "http:\/\/127\.0\.0\.1:\d+\/v1"$/m, `base_url = "http://127.0.0.1:${port}/v1"`);
    if (updated.startsWith(profile)) return writeConfig(path, updated);
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return writeConfig(path, profile);
}
const openCodeProvider = (port: number) => ({ name: 'grunt', npm: '@ai-sdk/openai-compatible', options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'local' }, models: { grunt: { name: 'grunt', tool_call: true, limit: { context: 128000, output: 8192 } } } });
export const opencodeConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode');
// Both Claude Code and OpenCode get a Grunt-owned file that opts a session into grunt for
// the main model and every native subagent. Their own settings files are never edited.
const quoted = (path: string) => /^[\w@%+=:,./-]+$/.test(path) ? path : `"${path}"`;
// OpenCode merges the file named by OPENCODE_CONFIG over its normal configuration, so the
// provider added below stays an ordinary extra model until a session sets this file.
export const opencodeProfilePath = () => join(opencodeConfigDir(), 'grunt.opencode.json');
const openCodeProfile = () => JSON.stringify({ $schema: 'https://opencode.ai/config.json', model: 'grunt/grunt', small_model: 'grunt/grunt' }, null, 2) + '\n';
// Adds a grunt provider and leaves OpenCode's default model alone; pick it with /models, or
// run `OPENCODE_CONFIG=<grunt.opencode.json> opencode` to use grunt for the session and its subagents.
export async function configureOpenCode(port = 8788): Promise<Change> {
  const directory = opencodeConfigDir();
  const path = join(directory, 'opencode.jsonc');
  let jsonc: string | undefined;
  try { jsonc = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const profile = () => writeConfig(opencodeProfilePath(), openCodeProfile());
  if (jsonc !== undefined) {
    const errors: Parameters<typeof parse>[1] = [];
    const saved = parse(jsonc, errors, { allowTrailingComma: true });
    if (errors.length) throw new Error('Cannot read OpenCode JSONC config; repair it, then run: npx usegrunt setup');
    const providers = objectOrEmpty(objectOrEmpty(saved, 'OpenCode JSONC config').provider, 'OpenCode JSONC providers');
    if (JSON.stringify(providers.grunt) === JSON.stringify(openCodeProvider(port))) return profile();
    return combine(await writeConfig(path, applyEdits(jsonc, modify(jsonc, ['provider', 'grunt'], openCodeProvider(port), { formattingOptions: { insertSpaces: true, tabSize: 2 } }))), await profile());
  }
  const json = join(directory, 'opencode.json');
  const saved = await readJson(json, 'OpenCode config');
  const provider = objectOrEmpty(saved.provider, 'OpenCode config');
  provider.grunt = openCodeProvider(port);
  return combine(await writeConfig(json, JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...saved, provider }, null, 2) + '\n'), await profile());
}
// Claude Code layers `claude --settings <file>` over the user's settings, and its `env` block
// reaches the session and its subagents. Every model alias a subagent may ask for maps to grunt,
// so nothing requests a model grunt does not serve.
// Claude Code sends an exported ANTHROPIC_API_KEY as x-api-key beside the auth token, and
// interactive sessions ask to approve it. An empty value in this file overrides the shell
// (verified on 2.1.331), so the person's real key never reaches grunt.
export const claudeProfilePath = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'grunt.settings.json');
const claudeEnv = (port: number) => ({
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ANTHROPIC_AUTH_TOKEN: 'local', ANTHROPIC_API_KEY: '',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'grunt', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'grunt', ANTHROPIC_DEFAULT_OPUS_MODEL: 'grunt', CLAUDE_CODE_SUBAGENT_MODEL: 'grunt'
});
export async function configureClaude(port = 8788): Promise<Change> {
  return writeConfig(claudeProfilePath(), JSON.stringify({ env: claudeEnv(port) }, null, 2) + '\n');
}

// Free services refuse a message repeated word for word as automated use, so each check differs.
const prompt = (tool: string) => `Reply only: grunt is ready for ${tool} (check ${randomInt(1000, 10000)}). Do not use tools or change files.`;
export interface Harness {
  id: 'pi' | 'codex' | 'opencode' | 'claude';
  name: string;
  binary: string;
  configure(port: number): Promise<Change | undefined>;
  // One non-interactive request through the harness itself.
  check(port: number): { args: string[]; env?: Record<string, string | undefined> };
  // The command that opts one session into grunt, using the real configured paths.
  launch(port: number): string;
  // Grunt-owned file `configure` writes, when the harness has one.
  profile?(env?: NodeJS.ProcessEnv): string;
  isConfigured?(env: NodeJS.ProcessEnv): Promise<boolean> | boolean;
  watchOutput?(text: string): 'quota' | 'upstream' | undefined;
}
const FREE_LIMIT = /FreeUsageLimitError|Free usage limit reached|free_tier_limit/;
const STREAM_ERROR = /level=ERROR\b(?![^\n]*\bsmall=true)[^\n]*message="stream error"/;
// OpenCode retries its free limit until the next UTC day and backs off failed model requests.
const watchOpenCodeOutput: Harness['watchOutput'] = text => FREE_LIMIT.test(text) ? 'quota' : STREAM_ERROR.test(text) ? 'upstream' : undefined;
export const HARNESSES: Harness[] = [
  { id: 'pi', name: 'Pi', binary: 'pi', configure: configurePi,
    check: () => ({ args: ['-p', '--provider', 'grunt', '--model', 'grunt', '--no-session', prompt('Pi')] }),
    launch: () => 'pi --provider grunt --model grunt', profile: piProfilePath,
    async isConfigured(env) {
      const config = JSON.parse(await readFile(piProfilePath(env), 'utf8')) as { providers?: { grunt?: { models?: Array<{ id?: string; name?: string }> } } };
      return config.providers?.grunt?.models?.some(model => model.id === 'grunt' || model.name === 'grunt') ?? false;
    } },
  { id: 'codex', name: 'Codex', binary: 'codex', configure: configureCodex,
    check: port => ({ args: ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '-c', 'model="grunt"',
      '-c', 'model_provider="grunt"', '-c', 'model_providers.grunt.name="grunt"', '-c', 'model_providers.grunt.wire_api="responses"',
      '-c', `model_providers.grunt.base_url="http://127.0.0.1:${port}/v1"`, '-c', 'model_providers.grunt.env_http_headers={"x-grunt-cwd"="PWD"}', '-c', 'model_providers.grunt.request_max_retries=0', prompt('Codex')] }),
    launch: () => 'usegrunt codex', profile: codexProfilePath, },
  { id: 'opencode', name: 'OpenCode', binary: 'opencode', configure: configureOpenCode,
    watchOutput: watchOpenCodeOutput,
    // grunt's own OpenCode source sets OPENCODE_CONFIG; check the user's config without it.
    check: () => ({ args: ['run', '--pure', '-m', 'grunt/grunt', prompt('OpenCode')], env: { OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_CONTENT: undefined } }),
    launch: () => `OPENCODE_CONFIG=${quoted(opencodeProfilePath())} opencode`, profile: opencodeProfilePath, },
  { id: 'claude', name: 'Claude Code', binary: 'claude', configure: configureClaude,
    check: port => ({ args: ['-p', '--model', 'grunt', prompt('Claude Code')], env: { ...claudeEnv(port), ANTHROPIC_API_KEY: undefined } }),
    launch: () => `claude --settings ${quoted(claudeProfilePath())} --model grunt`, profile: claudeProfilePath, }
];

export async function onPath(binary: string, path?: string, platform: NodeJS.Platform = process.platform) {
  const env = { ...process.env };
  if (path !== undefined) {
    if (platform === 'win32') {
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'PATH') delete env[key];
    }
    env.PATH = path;
  } else if (platform !== 'win32') {
    env.PATH = env.PATH ?? '';
  }
  if (platform !== 'win32') {
    // Prefix relative entries so spaces survive helper trimming without adding cwd colons to PATH.
    env.PATH = (env.PATH ?? '').split(':').map(entry => entry ? `${isAbsolute(entry) ? entry : `./${entry}`}/.` : '').join(':');
  }
  return defaultHasCommand(binary, env, platform);
}
export async function detectHarnesses(harnesses = HARNESSES, path?: string) {
  const found = await Promise.all(harnesses.map(harness => onPath(harness.binary, path)));
  return harnesses.filter((_, index) => found[index]);
}
export const launchLines = (harnesses: readonly Harness[], port: number) => harnesses.map(harness => `→ ${harness.name} on grunt: ${harness.launch(port)}`);
export async function configuredHarnesses(harnesses = HARNESSES, path?: string) {
  const ready = await Promise.all(harnesses.map(async harness => {
    if (!await onPath(harness.binary, path)) return false;
    try {
      if (harness.isConfigured) return await harness.isConfigured(process.env);
      if (!harness.profile) return false;
      await access(harness.profile(process.env), constants.R_OK);
      return true;
    } catch { return false; }
  }));
  return harnesses.filter((_, index) => ready[index]);
}
export async function runHarness(binary: string, args: string[], env: Record<string, string | undefined> = {}, timeoutMs = 240000,
  options: { cwd?: string; signal?: AbortSignal; watchOutput?: Harness['watchOutput'] } = {}) {
  const cwd = options.cwd ?? await mkdtemp(join(tmpdir(), 'grunt-harness-check-'));
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(env)) { if (value === undefined) delete merged[key]; else merged[key] = value; }
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<void> | undefined;
  let didClose = false;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      // A CLI's own children can hold stdout and stderr open after it exits, so
      // run it in its own process group and signal the whole group.
      const running = spawn(binary, args, { cwd, env: merged, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
      child = running;
      closed = new Promise<void>(done => running.once('close', () => { didClose = true; done(); }));
      onAbort = () => {
        reject(new Error(`${binary} did not answer within ${Math.round(timeoutMs / 1000)} seconds`));
        killProcessGroup(running.pid, 'SIGTERM');
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      let stdout = '', stderr = '', limited = false;
      const outputWatcher = 'watchOutput' in options ? options.watchOutput : binary === 'opencode' ? watchOpenCodeOutput : undefined;
      const watch = (text: string) => {
        const issue = outputWatcher?.(text);
        if (limited || !issue) return;
        limited = true;
        killProcessGroup(running.pid, 'SIGTERM');
        reject(issue === 'quota' ? new Error('quota exhausted: free usage limit reached') : new SourceError('upstream', `${binary} model request failed`));
      };
      running.stdout.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-65536); watch(stdout); });
      running.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-65536); watch(stderr); });
      running.once('error', () => reject(new Error(missingBinaryMessage(binary, `Could not run ${binary}`))));
      running.once('close', code => {
        const reason = setupFailureReason(new Error(stdout + '\n' + stderr));
        const reported = reason !== 'setup failed' ? reason
          : /\b(?:ModelNotFoundError|ProviderModelNotFoundError|model_not_found)\b/.test(stderr + stdout) ? 'model pool unavailable'
          : /\b(?:402|payment required|rate.?limit(?:ed)?|too many requests)\b/i.test(stderr + stdout) ? 'quota exhausted'
            : /\b(?:50[0-4]|bad gateway|service unavailable|internal server error|overloaded)\b/i.test(stderr + stdout) ? 'provider request failed' : undefined;
        if (code !== 0 || /^\s*(?:error|api error).*?(?:quota|429)/im.test(stdout)) {
          reject(reported === 'provider request failed' ? new SourceError('upstream', `${binary} model request failed`) : new Error(reported ?? `${binary} exited with code ${code}`));
        }
        else if (!stdout.trim()) reject(new Error(`${binary} printed no answer`));
        else resolve(stdout.trim());
      });
    });
  } finally {
    // Abort and quota detection can reject before a CLI exits. OpenCode may
    // ignore SIGTERM; reap it before removing its temporary configuration.
    if (onAbort) signal.removeEventListener('abort', onAbort);
    if (child?.pid && closed) {
      const pid = child.pid;
      const timer = setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 2000);
      try {
        if (!didClose) killProcessGroup(pid, 'SIGTERM');
        await closed;
      } finally { clearTimeout(timer); }
      // Reap descendants the CLI left behind after its output closed.
      if (process.platform !== 'win32') {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* Group already gone. */ }
      }
    }
    if (!options.cwd) await rm(cwd, { recursive: true, force: true });
  }
}
export async function connectHarness(harness: Harness, port: number, run = runHarness) {
  const change = await harness.configure(port);
  const check = harness.check(port);
  const answer = await run(harness.binary, check.args, check.env, undefined, { watchOutput: harness.watchOutput });
  return { change, answer };
}
