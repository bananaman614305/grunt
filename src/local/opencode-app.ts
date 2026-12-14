import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { Registry } from '../registry.js';
import { recordVerifiedCredential } from './attempt-context.js';
import { DeclarativeApp } from './declarative-app.js';
import { MetadataFlights } from './metadata-flight.js';
import { preferredLiveModel } from './model-catalog.js';
import { executable } from './multiplexer.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { OPENCODE_RUNTIME_READY_FILE } from './opencode-runtime-helpers.js';
import { hasOwnerMode } from './private-file.js';
import { noModelRefusal, SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { Sources } from './source.js';

const runtimePluginFile = 'grunt-opencode-runtime.mjs';
const runtimeReadyFile = OPENCODE_RUNTIME_READY_FILE;
// This plugin runs inside OpenCode. Native tool schemas remain available to the
// model, while the execution hook denies everything except Grunt's MCP tools.
export const openCodeRuntimePlugin = typeof GRUNT_OPENCODE_RUNTIME_PLUGIN !== 'undefined'
  ? GRUNT_OPENCODE_RUNTIME_PLUGIN
  : readFileSync(new URL('./opencode-runtime-plugin.mjs', import.meta.url), 'utf8');

export async function verifyOpenCode(source: Source, signal = AbortSignal.timeout(120000)) {
  const sources = new Sources([source]);
  try {
    await sources.complete({ model: 'opencode', cwd: process.cwd(), messages: [{ role: 'user', content: 'Reply only: grunt is ready. Do not use tools or change files.' }], tools: [], stream: false }, signal);
  } finally { await sources.close(); }
}

async function readOptional(path: string) {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return '{}';
  }
}

export function openCodeCredentialVersion(source: 'free' | 'native', key: string): string {
  return createHash('sha256').update(`opencode:${source}:${key}`).digest('hex');
}

async function openCodeLogin(directory: string): Promise<{ auth: Record<string, unknown>; version?: string }> {
  // Import the Zen login only. An old Grunt grant may include the former
  // relay URL, which must never become the app's provider endpoint.
  const grant = join(directory, 'opencode-free.json');
  const metadata = await lstat(grant).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (metadata?.isFile() && hasOwnerMode(metadata, 0o600)) {
    const key = parse(await readOptional(grant))?.provider?.opencode?.options?.apiKey;
    if (typeof key === 'string' && key) {
      return { auth: { opencode: { type: 'api', key } }, version: openCodeCredentialVersion('free', key) };
    }
  }
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const login = parse(process.env.OPENCODE_AUTH_CONTENT || await readOptional(join(data, 'opencode', 'auth.json')))?.opencode;
  if (login?.type === 'api' && typeof login.key === 'string') {
    return { auth: { opencode: { type: 'api', key: login.key } }, version: openCodeCredentialVersion('native', login.key) };
  }
  return { auth: {} };
}

export async function readOpenCodeLoginVersion(directory: string): Promise<string | undefined> {
  return (await openCodeLogin(directory)).version;
}

export function openCodeApp(directory: string, models?: () => readonly string[] | undefined, registry: () => Registry = () => bundledRegistry, signupModel?: string) {
  const resolvedRegistry = () => resolveRegistryMigrations(registry());
  const catalogReads = new MetadataFlights(15000);
  return new DeclarativeApp('opencode', {
    directory,
    registry: resolvedRegistry,
    installOnDemand: async () => Boolean(await executable('opencode').catch(() => undefined)),
    adapter: () => {
      const entry = resolvedRegistry().adapters.find(adapter => adapter.id === 'opencode');
      return isDeclarativeAppAdapter(entry) ? entry : undefined;
    },
    allowAcpToolUpdates: true,
    launchEnv: async (adapter, workspace, hasProjectInstructions, hostWorkspace) => {
      const env = adapter.declarativeApp.env!;
      await writeFile(join(hostWorkspace, runtimePluginFile), openCodeRuntimePlugin, { mode: 0o600, flag: 'wx' });
      const login = signupModel === undefined ? await openCodeLogin(directory) : { auth: {} };
      if (login.version) recordVerifiedCredential('opencode', login.version);
      return {
        ...env,
        OPENCODE_AUTH_CONTENT: JSON.stringify(login.auth),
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
        ? preferredLiveModel(adapter, models?.(), Object.keys(catalog.models), resolvedRegistry())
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
