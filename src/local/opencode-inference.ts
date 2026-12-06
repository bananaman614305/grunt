import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { stageProjectInstructions } from './harness.js';
import { ManagedOpenCodeProcess } from './managed-opencode-process.js';
import { executable } from './multiplexer.js';
import { replayTimeout, SourceError } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';
import type { McpToolEndpoint } from './mcp-tool-proxy.js';
import type { OpenCodeCatalog } from './opencode-catalog.js';
import { oneOpenCodeCall } from './opencode-upstream.js';

export const denyOpenCodeTools = [{ permission: '*', pattern: '*', action: 'deny' }];

async function readOptional(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return '{}';
  }
}

function zenOptions(content: string) {
  const options = parse(content)?.provider?.opencode?.options;
  return {
    ...(typeof options?.apiKey === 'string' ? { apiKey: options.apiKey } : {}),
    ...(typeof options?.baseURL === 'string' ? { baseURL: options.baseURL } : {}),
  };
}

export async function startOpenCodeInference(configFile: string | undefined, request: ModelRequest, signal: AbortSignal, modelID: string, catalog: OpenCodeCatalog | undefined, endpoint?: McpToolEndpoint) {
  const binary = await executable('opencode');
  const cwd = await mkdtemp(join(await realpath(tmpdir()), 'grunt-opencode-inference-'));
  const { maxTokens } = request;
  let upstream: Awaited<ReturnType<typeof oneOpenCodeCall>> | undefined;
  let managed: ManagedOpenCodeProcess | undefined;
  const close = async () => {
    upstream?.close();
    try { await managed?.stop(); }
    finally { await rm(cwd, { recursive: true, force: true }); }
  };
  try {
    const hasProjectInstructions = await stageProjectInstructions(request, cwd);
    // Carry over only the Zen login. Full OpenCode config can start MCP servers
    // or load project instructions and plugins before the first prompt.
    const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
    const dataHome = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
    const configFiles = [join(configHome, 'opencode', 'config.json'), join(configHome, 'opencode', 'opencode.json'),
      join(configHome, 'opencode', 'opencode.jsonc'), configFile].filter(path => path !== undefined);
    const configs = await Promise.all(configFiles.map(readOptional));
    const options = Object.assign({}, ...configs.map(zenOptions), zenOptions(process.env.OPENCODE_CONFIG_CONTENT || '{}'));
    const baseURL = options.baseURL ?? 'https://opencode.ai/zen/v1';
    const nativeText = !endpoint && new URL(baseURL).origin === 'https://opencode.ai';
    if (nativeText) await writeFile(join(cwd, 'bunfig.toml'), '');
    upstream = await oneOpenCodeCall(baseURL, signal, () => endpoint?.completedToolTurns() ?? 0, nativeText ? { binary, cwd } : undefined);
    const auth = parse(process.env.OPENCODE_AUTH_CONTENT || await readOptional(join(dataHome, 'opencode', 'auth.json')))?.opencode;
    const modelsPath = join(cwd, 'models.json');
    if (catalog) await writeFile(modelsPath, JSON.stringify({
      opencode: { ...catalog, models: { [modelID]: catalog.models[modelID] } }
    }), { mode: 0o600 });
    const password = randomUUID();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: join(cwd, 'config'), XDG_DATA_HOME: join(cwd, 'data'),
      XDG_CACHE_HOME: join(cwd, 'cache'), XDG_STATE_HOME: join(cwd, 'state'),
      OPENCODE_CONFIG_DIR: join(cwd, 'config', 'opencode'),
      OPENCODE_TEST_MANAGED_CONFIG_DIR: join(cwd, 'config', 'managed'),
      OPENCODE_AUTH_CONTENT: JSON.stringify(auth?.type === 'api' ? { opencode: auth } : {}),
      OPENCODE_DB: ':memory:',
      OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      ...(catalog ? { OPENCODE_MODELS_PATH: modelsPath } : {}),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_AUTOCOMPACT: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        provider: { opencode: { options: { ...options, baseURL: upstream.url } } }, permission: { '*': 'deny' },
        mcp: endpoint ? { grunt: { type: 'remote', url: endpoint.url, headers: endpoint.headers, oauth: false, timeout: endpoint.timeoutMs + 1000 } } : {},
        // Project config stays disabled. The native loader can read this one file by absolute path.
        instructions: hasProjectInstructions ? [join(cwd, 'AGENTS.md')] : [],
        snapshot: false, share: 'disabled', agent: { title: { disable: true }, grunt: {
          mode: 'primary', permission: { '*': 'deny' },
          // A blank override suppresses OpenCode's interactive coding prompt
          // while its native instructions loader still includes project rules.
          ...(nativeText ? { prompt: ' ' } : {}),
        } },
      }),
    };
    delete env.OPENCODE_CONFIG;
    delete env.OPENCODE_PERMISSION;
    delete env.OPENCODE_WORKSPACE_ID;
    delete env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX;
    if (maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0) env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX = String(maxTokens);
    signal.throwIfAborted();
    const grouped = process.platform !== 'win32';
    const child = spawn(binary, ['serve', '--pure', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd, env, stdio: ['ignore', 'pipe', 'ignore'], detached: grouped,
    });
    managed = new ManagedOpenCodeProcess(child, grouped);
    const ready = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    const base = await new Promise<string>((resolve, reject) => {
      let output = '';
      const stopped = () => reject(new SourceError('upstream', 'OpenCode inference server stopped during startup'));
      const aborted = () => reject(replayTimeout('OpenCode server startup timed out', true));
      child.once('error', stopped);
      child.once('exit', stopped);
      ready.addEventListener('abort', aborted, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-8192);
        const address = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (address) { ready.removeEventListener('abort', aborted); resolve(address); }
      });
      if (ready.aborted) aborted();
    });
    return { base, cwd, close, password, nativeText, failure: upstream.failure };
  } catch (error) {
    await close();
    throw error;
  }
}
