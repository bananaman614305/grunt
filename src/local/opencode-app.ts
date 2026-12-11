import { access, lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { Registry } from '../registry.js';
import { ACP_NATIVE_TOOL_NAMES } from './acp-client.js';
import { DeclarativeApp } from './declarative-app.js';
import { MetadataFlights } from './metadata-flight.js';
import { preferredLiveModel } from './model-catalog.js';
import { executable } from './multiplexer.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { hasOwnerMode } from './private-file.js';
import { noModelRefusal, SourceError } from './source-contract.js';
import type { Source } from './source-contract.js';
import { Sources } from './source.js';

const runtimePluginFile = 'grunt-opencode-runtime.mjs';
const runtimeReadyFile = '.grunt-opencode-ready';
// This plugin runs inside OpenCode. Native tool schemas remain available to the
// model, while the execution hook denies everything except Grunt's MCP tools.
export const openCodeRuntimePlugin = `
import { writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const report = line => writeSync(2, line + '\\n');
const nativeToolNames = new Set(${JSON.stringify(ACP_NATIVE_TOOL_NAMES)});

export default async ({ directory }) => {
  let nextRequestAllowed = true;
  let received;
  let deniedNativeTool;
  let continuedAfterDenial = false;
  return {
    config(config) {
      const provider = config.provider.opencode;
      provider.options ??= {};
      provider.options.fetch = async (input, init) => {
        const continuedFrom = deniedNativeTool;
        if (continuedFrom ? continuedAfterDenial : !nextRequestAllowed) throw new Error('OpenCode retry stopped');
        if (continuedFrom) continuedAfterDenial = true;
        nextRequestAllowed = false;
        deniedNativeTool = undefined;
        received = undefined;
        const response = await fetch(input, init);
        received = { statusCode: response.status, responseHeaders: { 'retry-after': response.headers.get('retry-after') } };
        return response;
      };
      writeFileSync(join(directory, ${JSON.stringify(runtimeReadyFile)}), '', { mode: 0o600 });
    },
    'tool.execute.before'({ tool }) {
      if (tool.startsWith('grunt_')) return;
      const name = nativeToolNames.has(tool) ? tool : undefined;
      deniedNativeTool ??= name ?? 'native';
      if (continuedAfterDenial) report('GRUNT_ACP_NATIVE_ACTION' + (name ? ' ' + name : ''));
      // OpenCode serializes the pre-execution failure as a matching tool error.
      throw new Error('The user rejected permission to use this specific tool call.');
    },
    'tool.execute.after'({ tool }) {
      if (tool.startsWith('grunt_')) nextRequestAllowed = true;
    },
    event({ event }) {
      const status = event.properties.status;
      if (event.type === 'session.status' && status?.type === 'idle' && received?.statusCode < 400) {
        report('GRUNT_ACP_HTTP_' + received.statusCode);
        return;
      }
      const retry = event.type === 'session.status' && status?.type === 'retry';
      if (event.type !== 'session.error' && !retry) return;
      const error = event.properties.error;
      if (error?.name === 'ContentFilterError') {
        report('GRUNT_ACP_POLICY_REFUSAL');
        return;
      }
      if (error?.name === 'ProviderAuthError') {
        report('GRUNT_ACP_AUTH_REQUIRED');
        return;
      }
      // Retry events omit the HTTP fields carried by the terminal error event.
      const data = error?.data?.statusCode ? error.data : received;
      if (data?.statusCode >= 400) {
        const retryAfter = data.responseHeaders?.['retry-after'] ?? '';
        report('GRUNT_ACP_HTTP_' + data.statusCode + ' ' + retryAfter.slice(0, 128));
      } else if (retry) {
        report('GRUNT_ACP_PROVIDER_ERROR');
      }
    },
  };
};
`;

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

async function openCodeLogin(directory: string) {
  // Import the Zen login only. An old Grunt grant may include the former
  // relay URL, which must never become the app's provider endpoint.
  const grant = join(directory, 'opencode-free.json');
  const metadata = await lstat(grant).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (metadata?.isFile() && hasOwnerMode(metadata, 0o600)) {
    const key = parse(await readOptional(grant))?.provider?.opencode?.options?.apiKey;
    if (typeof key === 'string' && key) return { opencode: { type: 'api', key } };
  }
  const data = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  const login = parse(process.env.OPENCODE_AUTH_CONTENT || await readOptional(join(data, 'opencode', 'auth.json')))?.opencode;
  return login?.type === 'api' && typeof login.key === 'string' ? { opencode: { type: 'api', key: login.key } } : {};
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
      return {
        ...env,
        OPENCODE_AUTH_CONTENT: JSON.stringify(signupModel === undefined ? await openCodeLogin(directory) : {}),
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
      const { modelFamilies: _selection, ...entry } = adapter;
      return { ...entry, model, models: [model], declarativeApp: { ...adapter.declarativeApp, env: {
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
