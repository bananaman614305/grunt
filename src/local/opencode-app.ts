import { access, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';
import { bundledRuntimeRegistry, isDeclarativeAppAdapter } from '../registry.js';
import type { Registry } from '../registry.js';
import { recordVerifiedCredential } from './attempt-context.js';
import { cliConversation } from './cli-tool-choice.js';
import { DeclarativeApp } from './declarative-app.js';
import type { McpToolEndpoint } from './mcp-tool-proxy.js';
import { MetadataFlights } from './metadata-flight.js';
import { preferredLiveModel } from './model-catalog.js';
import { executable } from './multiplexer.js';
import { openCodeApiKeyVersion, readOpenCodeCatalog } from './opencode-catalog.js';
import { bundleOpenCodeRuntimePlugin } from './opencode-runtime-bundle.mjs';
import {
  ACP_NATIVE_TOOL_NAMES,
  OPENCODE_CONVERSATION_FILE,
  OPENCODE_HAS_TOOLS_ENV,
  OPENCODE_RUNTIME_READY_FILE
} from './opencode-runtime-plugin.js';
import { readPrivateJson } from './private-file.js';
import { extractUsageCounts, noModelRefusal, SourceError } from './source-contract.js';
import type { ModelRequest, Source, UsageCounts } from './source-contract.js';
import type { AcpStderrEvent } from './acp-client.js';
import { PromptPolicyRefusal } from './provider-error.js';
import { quotaRetryAfter } from './quota-timing.js';
import { Sources } from './source.js';

const runtimePluginFile = 'grunt-opencode-runtime.mjs';
const runtimeReadyFile = OPENCODE_RUNTIME_READY_FILE;
let developmentRuntimePlugin: Promise<string> | undefined;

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

/** Decodes the GRUNT_ACP_* stderr markers the OpenCode runtime plugin emits. */
export function parseAcpUsageEvent(line: string): Extract<AcpStderrEvent, { type: 'start' | 'end' | 'usage' }> | undefined {
  if (line.length > 4096) return undefined;
  const start = /^GRUNT_ACP_USAGE_START ([1-9]\d{0,14})$/.exec(line);
  if (start) {
    const id = Number(start[1]);
    return Number.isSafeInteger(id) ? { type: 'start', id } : undefined;
  }
  const end = /^GRUNT_ACP_USAGE_END ([1-9]\d{0,14})$/.exec(line);
  if (end) {
    const id = Number(end[1]);
    return Number.isSafeInteger(id) ? { type: 'end', id } : undefined;
  }
  if (!line.startsWith('GRUNT_ACP_USAGE ')) return undefined;
  try {
    const parsed: unknown = JSON.parse(line.slice('GRUNT_ACP_USAGE '.length));
    const usage = extractUsageCounts(parsed);
    if (!usage) return undefined;
    const rawId = asRecord(parsed)?.id;
    if (rawId !== undefined) {
      if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0) return undefined;
      return { type: 'usage', usage, id: rawId };
    }
    return { type: 'usage', usage };
  } catch {
    return undefined;
  }
}

export function parseAcpUsage(line: string): UsageCounts | undefined {
  const event = parseAcpUsageEvent(line);
  return event?.type === 'usage' ? event.usage : undefined;
}

export function acpDiagnosticError(source: string, line: string): SourceError | undefined {
  if (line === 'GRUNT_ACP_POLICY_REFUSAL') return new PromptPolicyRefusal(`${source} refused the prompt`);
  if (line === 'GRUNT_ACP_AUTH_REQUIRED') return new SourceError('logged_out', `${source} requires sign-in. Run: usegrunt add ${source}`);
  const native = /^GRUNT_ACP_NATIVE_ACTION(?: ([a-z]+))?$/.exec(line);
  if (native) {
    const name = native[1] && ACP_NATIVE_TOOL_NAMES.includes(native[1]) ? ` (${native[1]})` : '';
    return new SourceError('refused', `${source} attempted an unexpected native action${name}`);
  }
  if (line === 'GRUNT_ACP_HISTORY_REPLAY_FAILED') return new SourceError('upstream', `${source} failed to replay conversation history`);
  if (line === 'GRUNT_ACP_PROVIDER_ERROR') return new SourceError('upstream', `${source} model request failed`);
  const http = /^GRUNT_ACP_HTTP_([45]\d\d)(?: (.{0,128}))?$/.exec(line);
  if (!http) return;
  const status = Number(http[1]);
  const diagnostics = { httpStatus: status };
  if (status === 429) return new SourceError('quota', `${source} reported quota exhaustion`, quotaRetryAfter(http[2]?.trim() || null), undefined, diagnostics);
  if (status === 401) return new SourceError('logged_out', `${source} requires sign-in. Run: usegrunt add ${source}`, undefined, undefined, diagnostics);
  if (status === 403) return new PromptPolicyRefusal(`${source} refused the prompt`, diagnostics);
  return new SourceError('upstream', `${source} model request failed`, undefined, undefined, diagnostics);
}

export function openCodeAcpStderr(source: string, line: string): AcpStderrEvent | undefined {
  if (line.startsWith('GRUNT_ACP_USAGE')) return parseAcpUsageEvent(line) ?? { type: 'ignore' };
  const error = acpDiagnosticError(source, line);
  return error ? { type: 'error', error } : undefined;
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
  try {
    const parsed: unknown = await readPrivateJson(path, {
      ...(requireOwner0600 ? { mode: 0o600 } : { mode: 0, mask: 0o077 }),
      rawOpenErrors: true,
      parse: text => parse(text)
    });
    return asRecord(parsed);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return undefined;
    if (requireOwner0600 && (code === 'EACCES' || code === 'EPERM')) return undefined;
    if (error instanceof Error && (
      error.message === 'Unsafe private file'
      || (process.platform === 'win32' && error.message === 'Expected a regular file in the Grunt configuration directory')
    )) {
      return undefined;
    }
    throw error;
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

export async function stageOpenCodeConversation(
  request: ModelRequest,
  prompt: string,
  hostWorkspace: string,
  endpoint?: McpToolEndpoint
): Promise<string | undefined> {
  const conversation = cliConversation(request, prompt);
  if (!conversation) return undefined;
  const aliases = endpoint?.toolAliases;
  const messages = aliases?.size
    ? conversation.messages.map(message => {
      if (message.role !== 'assistant' || !message.tool_calls?.length) return message;
      return {
        ...message,
        tool_calls: message.tool_calls.map(call => {
          const alias = aliases.get(call.function.name);
          return alias
            ? { ...call, function: { ...call.function, name: `grunt_${alias}` } }
            : call;
        })
      };
    })
    : conversation.messages;
  await writeFile(
    join(hostWorkspace, OPENCODE_CONVERSATION_FILE),
    JSON.stringify({ marker: conversation.marker, messages }),
    { mode: 0o600, flag: 'wx' }
  );
  return conversation.marker;
}

export function openCodeApp(directory: string, models?: () => readonly string[] | undefined, registry: () => Registry = () => bundledRuntimeRegistry, signupModel?: string) {
  const catalogReads = new MetadataFlights(15000);
  return new DeclarativeApp('opencode', {
    directory,
    registry,
    replaysHistory: true,
    installOnDemand: async () => Boolean(await executable('opencode').catch(() => undefined)),
    adapter: () => {
      const entry = registry().adapters.find(adapter => adapter.id === 'opencode');
      return isDeclarativeAppAdapter(entry) ? entry : undefined;
    },
    allowAcpToolUpdates: true,
    acpStderr: openCodeAcpStderr,
    launchEnv: async (adapter, workspace, hasProjectInstructions, hostWorkspace, request) => {
      const env = adapter.declarativeApp.env!;
      await writeFile(join(hostWorkspace, runtimePluginFile), await loadOpenCodeRuntimePlugin(), { mode: 0o600, flag: 'wx' });
      const auth = signupModel === undefined ? await readOpenCodeLogin(directory) : {};
      if (auth.opencode) {
        recordVerifiedCredential('opencode', openCodeApiKeyVersion(auth.opencode.key));
      }
      return {
        ...env,
        OPENCODE_AUTH_CONTENT: JSON.stringify(auth),
        [OPENCODE_HAS_TOOLS_ENV]: request && request.tools.length > 0 ? '1' : '0',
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
    prepareAcpPrompt: ({ request, prompt, hostWorkspace, endpoint }) =>
      stageOpenCodeConversation(request, prompt, hostWorkspace, endpoint),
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
