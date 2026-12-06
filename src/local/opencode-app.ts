import { lstat, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import type { Registry } from '../registry.js';
import { ACP_RATE_LIMIT_DIAGNOSTIC } from './acp-client.js';
import { DeclarativeApp } from './declarative-app.js';
import { MetadataFlights } from './metadata-flight.js';
import { preferredLiveModel } from './model-catalog.js';
import { executable } from './multiplexer.js';
import { readOpenCodeCatalog } from './opencode-catalog.js';
import { hasOwnerMode } from './private-file.js';
import { noModelRefusal } from './source-contract.js';
import type { Source } from './source-contract.js';
import { Sources } from './source.js';

const quotaPluginFile = 'grunt-provider-quota.mjs';
// ACP omits provider HTTP metadata while OpenCode sleeps between attempts.
// Use its provider fetch hook to report rate limits on the original connection.
const quotaPlugin = `
import { writeSync } from 'node:fs';

export default async () => ({
  config(config) {
    const provider = config.provider.opencode;
    provider.options ??= {};
    provider.options.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (response.status !== 429) return response;
      const retryAfter = response.headers.get('retry-after') ?? '';
      writeSync(2, ${JSON.stringify(ACP_RATE_LIMIT_DIAGNOSTIC)} + retryAfter.slice(0, 128) + '\\n');
      // Grunt terminates the session on this diagnostic. Keep the response
      // from reaching OpenCode's retry scheduler in the meantime.
      return new Promise(() => {});
    };
  },
});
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

export function openCodeApp(directory: string, models?: () => readonly string[], registry: () => Registry = () => bundledRegistry) {
  const resolvedRegistry = () => resolveRegistryMigrations(registry());
  const catalogReads = new MetadataFlights(15000);
  return new DeclarativeApp('opencode', {
    directory,
    installOnDemand: async () => Boolean(await executable('opencode').catch(() => undefined)),
    adapter: () => {
      const entry = resolvedRegistry().adapters.find(adapter => adapter.id === 'opencode');
      return isDeclarativeAppAdapter(entry) ? entry : undefined;
    },
    launchEnv: async (adapter, workspace, hasProjectInstructions, hostWorkspace) => {
      const env = adapter.declarativeApp.env!;
      await writeFile(join(hostWorkspace, quotaPluginFile), quotaPlugin, { mode: 0o600, flag: 'wx' });
      return {
        ...env,
        OPENCODE_AUTH_CONTENT: JSON.stringify(await openCodeLogin(directory)),
        // Keep plugin discovery and native logs in the disposable workspace.
        HOME: workspace,
        XDG_CONFIG_HOME: join(workspace, 'config'),
        XDG_DATA_HOME: join(workspace, 'data'),
        XDG_STATE_HOME: join(workspace, 'state'),
        // The bundled plugin has no npm dependencies.
        npm_config_offline: 'true',
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...JSON.parse(env.OPENCODE_CONFIG_CONTENT!),
          plugin: [join(workspace, quotaPluginFile)],
          ...(hasProjectInstructions ? { instructions: [join(workspace, 'AGENTS.md')] } : {}),
        }),
      };
    },
    prepare: async (adapter, signal) => {
      const catalog = await catalogReads.run('models', readOpenCodeCatalog, signal);
      const model = preferredLiveModel('opencode', models?.() ?? adapter.models ?? [adapter.model!],
        Object.keys(catalog.models), resolvedRegistry());
      if (!model) throw noModelRefusal('OpenCode currently offers no allowlisted free models');
      const selected = `opencode/${model}`;
      return { ...adapter, model, declarativeApp: { ...adapter.declarativeApp, env: {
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
          permission: { '*': 'deny', read: 'ask', 'grunt_*': 'allow' },
          agent: { title: { disable: true }, grunt: { mode: 'primary', prompt: ' ' } },
          default_agent: 'grunt', snapshot: false, share: 'disabled',
        }),
      } } };
    },
  });
}
