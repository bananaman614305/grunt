import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { bundledRuntimeRegistry, isDeclarativeAppAdapter } from '../registry.js';
import type { Registry } from '../registry.js';
import { recordVerifiedCredential } from './attempt-context.js';
import { DeclarativeApp } from './declarative-app.js';
import { MetadataFlights } from './metadata-flight.js';
import { preferredLiveModel } from './model-catalog.js';
import { executable } from './multiplexer.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { OPENCODE_RUNTIME_READY_FILE } from './opencode-runtime-plugin.js';
import { hasOwnerMode, openPrivateFile } from './private-file.js';
import { noModelRefusal, SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { Sources } from './source.js';

const runtimePluginFile = 'grunt-opencode-runtime.mjs';
const runtimeReadyFile = OPENCODE_RUNTIME_READY_FILE;
let developmentRuntimePlugin: Promise<string> | undefined;

async function bundleOpenCodeRuntimePlugin(): Promise<string> {
  const { build } = await import('esbuild');
  const { outputFiles } = await build({
    stdin: {
      contents: "export { default } from './opencode-runtime-plugin.js';",
      resolveDir: dirname(fileURLToPath(import.meta.url)),
    },
    bundle: true,
    write: false,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
  });
  return outputFiles[0]!.text;
}

// This plugin runs inside OpenCode. Native tool schemas remain available to the
// model, while the execution hook denies everything except Grunt's MCP tools.
export async function loadOpenCodeRuntimePlugin(): Promise<string> {
  if (typeof GRUNT_OPENCODE_RUNTIME_PLUGIN !== 'undefined') {
    return GRUNT_OPENCODE_RUNTIME_PLUGIN;
  }
  try {
    return await readFile(new URL('./opencode-runtime-plugin.mjs', import.meta.url), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (!developmentRuntimePlugin) {
      developmentRuntimePlugin = bundleOpenCodeRuntimePlugin().catch(failure => {
        developmentRuntimePlugin = undefined;
        throw failure;
      });
    }
    return await developmentRuntimePlugin;
  }
}

export function openCodeApiKeyVersion(key: string): string {
  return createHash('sha256').update(`opencode:api:${key}`).digest('hex');
}

export function opencodeNativeAuthPath(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(data, 'opencode', 'auth.json');
}

export async function verifyOpenCode(source: Source, signal = AbortSignal.timeout(120000)) {
  const sources = new Sources([source]);
  try {
    await sources.complete({ model: 'opencode', cwd: process.cwd(), messages: [{ role: 'user', content: 'Reply only: grunt is ready. Do not use tools or change files.' }], tools: [], stream: false }, signal);
  } finally { await sources.close(); }
}

async function readPrivateJsonc(path: string, requireOwner0600: boolean): Promise<Record<string, unknown> | undefined> {
  let file: Awaited<ReturnType<typeof openPrivateFile>> | undefined;
  try {
    file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return undefined;
    if (requireOwner0600 && (code === 'EACCES' || code === 'EPERM')) return undefined;
    if (process.platform === 'win32' && error instanceof Error && error.message === 'Expected a regular file in the Grunt configuration directory') {
      return undefined;
    }
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) return undefined;
    if (requireOwner0600 ? !hasOwnerMode(stat, 0o600) : (process.platform !== 'win32' && stat.uid !== process.getuid?.())) {
      return undefined;
    }
    const parsed: unknown = parse(await file.readFile('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } finally {
    await file.close();
  }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;

export async function readOpenCodeLogin(directory: string): Promise<{ opencode?: { type: 'api'; key: string } }> {
  // Import the Zen login only. An old Grunt grant may include the former
  // relay URL, which must never become the app's provider endpoint.
  const grantDoc = await readPrivateJsonc(join(directory, 'opencode-free.json'), true);
  const key = asRecord(asRecord(asRecord(grantDoc?.provider)?.opencode)?.options)?.apiKey;
  if (typeof key === 'string' && key) return { opencode: { type: 'api', key } };
  const authEnv = process.env.OPENCODE_AUTH_CONTENT;
  const authDoc = authEnv
    ? asRecord(parse(authEnv))
    : await readPrivateJsonc(opencodeNativeAuthPath(), false);
  const login = asRecord(authDoc?.opencode);
  return login?.type === 'api' && typeof login.key === 'string'
    ? { opencode: { type: 'api', key: login.key } }
    : {};
}

export async function readOpenCodeEffectiveVersion(directory: string): Promise<string | undefined> {
  const auth = await readOpenCodeLogin(directory);
  return auth.opencode ? openCodeApiKeyVersion(auth.opencode.key) : undefined;
}

export function openCodeApp(directory: string, models?: () => readonly string[] | undefined, registry: () => Registry = () => bundledRuntimeRegistry, signupModel?: string) {
  const catalogReads = new MetadataFlights(15000);
  return new DeclarativeApp('opencode', {
    directory,
    registry,
    installOnDemand: async () => Boolean(await executable('opencode').catch(() => undefined)),
    adapter: () => {
      const entry = registry().adapters.find(adapter => adapter.id === 'opencode');
      return isDeclarativeAppAdapter(entry) ? entry : undefined;
    },
    allowAcpToolUpdates: true,
    launchEnv: async (adapter, workspace, hasProjectInstructions, hostWorkspace) => {
      const env = adapter.declarativeApp.env!;
      await writeFile(join(hostWorkspace, runtimePluginFile), await loadOpenCodeRuntimePlugin(), { mode: 0o600, flag: 'wx' });
      const auth = signupModel === undefined ? await readOpenCodeLogin(directory) : {};
      if (auth.opencode) {
        recordVerifiedCredential('opencode', openCodeApiKeyVersion(auth.opencode.key));
      }
      return {
        ...env,
        OPENCODE_AUTH_CONTENT: JSON.stringify(auth),
        // Keep plugin discovery and native logs in the disposable workspace.
        HOME: workspace,
        XDG_CONFIG_HOME: join(workspace, 'config'),
        XDG_DATA_HOME: join(workspace, 'data'),
        XDG_STATE_HOME: join(workspace, 'state'),
        // The bundled plugin has no npm dependencies.
        npm_config_offline: 'true',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...JSON.parse(env.OPENCODE_CONFIG_CONTENT!),
          plugin: [join(workspace, runtimePluginFile)],
          ...(hasProjectInstructions ? { instructions: [join(workspace, 'AGENTS.md')] } : {}),
        }),
      };
    },
    beforeAcpPrompt: async hostWorkspace => {
      await access(join(hostWorkspace, runtimeReadyFile)).catch(() => {
        throw new SourceError('upstream', 'OpenCode did not load its native tool guard');
      });
    },
    prepare: async (adapter, signal) => {
      const catalog = await catalogReads.run('models', shared => readOpenCodeCatalog(shared, fetch, signupModel === undefined ? 'coding' : 'signup'), signal);
      const model = signupModel === undefined
        ? preferredLiveModel(adapter, models?.(), Object.keys(catalog.models), registry())
        : Object.hasOwn(catalog.models, signupModel) ? signupModel : undefined;
      if (!model) throw noModelRefusal('OpenCode currently offers no allowlisted free models');
      const selected = `opencode/${model}`;
      return { ...adapter, model, models: [model], declarativeApp: { ...adapter.declarativeApp, env: {
        ...adapter.declarativeApp.env,
        OPENCODE_DB: ':memory:',
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
        OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_AUTOCOMPACT: '1',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: selected, small_model: selected, enabled_providers: ['opencode'],
          provider: { opencode: { whitelist: [model] } },
          // Keep the final deny rule path-scoped so OpenCode retains its tool
          // schemas. The wildcard and the execution hook deny native actions.
          permission: { '*': { '*': 'deny', './**': 'deny' }, 'grunt_*': 'allow' },
          agent: { title: { disable: true } },
          snapshot: false, share: 'disabled',
        }),
      } } };
    },
  });
}
