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
const maxUsageLineChars = 256 * 1024;
const maxUsageJsonBytes = 2 * 1024 * 1024;
const nonNegInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const reportUsage = usage => {
  if (!usage) return false;
  const inputTokens = nonNegInt(usage.inputTokens);
  const outputTokens = nonNegInt(usage.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return false;
  const cached = nonNegInt(usage.cachedInputTokens);
  const reasoning = nonNegInt(usage.reasoningTokens);
  const payload = {
    inputTokens,
    outputTokens,
    ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
  };
  const line = 'GRUNT_ACP_USAGE ' + JSON.stringify(payload);
  if (line.length <= 4096) {
    report(line);
    return true;
  }
  return false;
};

const extractWireUsage = (obj, state) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  if (obj.type === 'message_start' && obj.message?.usage) {
    const u = obj.message.usage;
    const base = nonNegInt(u.input_tokens);
    const cacheRead = nonNegInt(u.cache_read_input_tokens);
    const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
    if (base !== undefined) {
      state.anthropicInput = base + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (cacheRead !== undefined) state.anthropicCached = cacheRead;
    }
    const out = nonNegInt(u.output_tokens);
    if (out !== undefined) state.anthropicOutput = out;
    if (state.anthropicInput !== undefined && state.anthropicOutput !== undefined) {
      state.usage = {
        inputTokens: state.anthropicInput,
        outputTokens: state.anthropicOutput,
        ...(state.anthropicCached !== undefined ? { cachedInputTokens: state.anthropicCached } : {})
      };
    }
    return;
  }
  if (obj.type === 'message_delta' && obj.usage) {
    const u = obj.usage;
    const base = nonNegInt(u.input_tokens);
    const cacheRead = nonNegInt(u.cache_read_input_tokens);
    const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
    if (base !== undefined) {
      state.anthropicInput = base + (cacheRead ?? 0) + (cacheWrite ?? 0);
      if (cacheRead !== undefined) state.anthropicCached = cacheRead;
    }
    const out = nonNegInt(u.output_tokens);
    if (out !== undefined) state.anthropicOutput = out;
    if (state.anthropicInput !== undefined && state.anthropicOutput !== undefined) {
      state.usage = {
        inputTokens: state.anthropicInput,
        outputTokens: state.anthropicOutput,
        ...(state.anthropicCached !== undefined ? { cachedInputTokens: state.anthropicCached } : {})
      };
    }
    return;
  }
  const u = obj.usage ?? obj.response?.usage;
  if (u && typeof u === 'object' && !Array.isArray(u)) {
    const isAnthropic = obj.type === 'message' && (u.cache_read_input_tokens !== undefined || u.cache_creation_input_tokens !== undefined);
    const rawIn = nonNegInt(u.prompt_tokens) ?? nonNegInt(u.input_tokens);
    const rawOut = nonNegInt(u.completion_tokens) ?? nonNegInt(u.output_tokens);
    if (rawIn !== undefined && rawOut !== undefined) {
      const cacheRead = nonNegInt(u.cache_read_input_tokens);
      const cacheWrite = nonNegInt(u.cache_creation_input_tokens);
      const inputTokens = isAnthropic ? rawIn + (cacheRead ?? 0) + (cacheWrite ?? 0) : rawIn;
      const cached = isAnthropic
        ? cacheRead
        : (nonNegInt(u.prompt_tokens_details?.cached_tokens) ?? nonNegInt(u.input_tokens_details?.cached_tokens) ?? nonNegInt(u.prompt_cache_hit_tokens) ?? nonNegInt(u.cached_tokens));
      const reasoning = nonNegInt(u.completion_tokens_details?.reasoning_tokens) ?? nonNegInt(u.output_tokens_details?.reasoning_tokens) ?? nonNegInt(u.reasoning_tokens);
      state.usage = {
        inputTokens,
        outputTokens: rawOut,
        ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
        ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
      };
      return;
    }
  }
  const gm = obj.usageMetadata ?? obj.response?.usageMetadata;
  if (gm && typeof gm === 'object' && !Array.isArray(gm)) {
    const inputTokens = nonNegInt(gm.promptTokenCount);
    const cand = nonNegInt(gm.candidatesTokenCount);
    const thoughts = nonNegInt(gm.thoughtsTokenCount);
    if (inputTokens !== undefined && cand !== undefined) {
      const cached = nonNegInt(gm.cachedContentTokenCount);
      state.usage = {
        inputTokens,
        outputTokens: cand + (thoughts ?? 0),
        ...(cached !== undefined && cached <= inputTokens ? { cachedInputTokens: cached } : {}),
        ...(thoughts !== undefined ? { reasoningTokens: thoughts } : {})
      };
    }
  }
};

const extractEventTokens = tokens => {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return undefined;
  const rawIn = nonNegInt(tokens.input);
  const rawOut = nonNegInt(tokens.output);
  if (rawIn === undefined || rawOut === undefined) return undefined;
  const cacheRead = nonNegInt(tokens.cache?.read);
  const cacheWrite = nonNegInt(tokens.cache?.write);
  const reasoning = nonNegInt(tokens.reasoning);
  const inputTokens = rawIn + (cacheRead ?? 0) + (cacheWrite ?? 0);
  const outputTokens = rawOut + (reasoning ?? 0);
  if (inputTokens === 0 && outputTokens === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cacheRead !== undefined && cacheRead <= inputTokens ? { cachedInputTokens: cacheRead } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {})
  };
};

export default async ({ directory }) => {
  let nextRequestAllowed = true;
  let received;
  let deniedNativeTool;
  let continuedAfterDenial = false;
  let fetchEmittedUsage = false;
  const reportedEvents = new Set();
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
        fetchEmittedUsage = false;
        let requestInit = init;
        let injectedStreamOptions = false;
        let isStreamRequest = false;
        const url = String(typeof input === 'string' ? input : input?.url ?? '');
        if (typeof init?.body === 'string') {
          try {
            const parsed = JSON.parse(init.body);
            if (parsed && typeof parsed === 'object' && parsed.stream === true) {
              isStreamRequest = true;
              if (url.includes('/chat/completions')) {
                const so = parsed.stream_options && typeof parsed.stream_options === 'object' ? parsed.stream_options : {};
                if (so.include_usage !== true && so.include_usage !== false) {
                  parsed.stream_options = { ...so, include_usage: true };
                  const headers = new Headers(init.headers);
                  headers.delete('content-length');
                  requestInit = { ...init, headers, body: JSON.stringify(parsed) };
                  injectedStreamOptions = true;
                }
              }
            }
          } catch {}
        }
        let response = await fetch(input, requestInit);
        if (response.status === 400 && injectedStreamOptions) {
          await response.body?.cancel?.().catch(() => {});
          response = await fetch(input, init);
        }
        received = { statusCode: response.status, responseHeaders: { 'retry-after': response.headers.get('retry-after') } };
        if (response.status < 200 || response.status >= 300 || !response.body) return response;
        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const isSse = contentType.includes('text/event-stream') || (isStreamRequest && !contentType.includes('application/json'));
        const decoder = new TextDecoder('utf-8');
        const state = {};
        let lineBuffer = '';
        let lineOversized = false;
        let emitted = false;
        const jsonParts = [];
        let jsonBytes = 0;
        let jsonOversized = false;
        const emit = () => {
          if (emitted || !state.usage) return;
          if (reportUsage(state.usage)) {
            emitted = true;
            fetchEmittedUsage = true;
          }
        };
        const parseSseLine = rawLine => {
          const line = rawLine.endsWith('\\r') ? rawLine.slice(0, -1) : rawLine;
          if (!line.startsWith('data:')) return;
          const payload = line.slice(5).trim();
          if (!payload) return;
          if (payload === '[DONE]') { emit(); return; }
          if (!payload.includes('"usage"') && !payload.includes('"usageMetadata"') && !payload.includes('"message_stop"') && !payload.includes('"response.completed"') && !payload.includes('"response.incomplete"')) return;
          try {
            const parsed = JSON.parse(payload);
            extractWireUsage(parsed, state);
            if (parsed?.type === 'message_stop' || parsed?.type === 'response.completed' || parsed?.type === 'response.incomplete') emit();
          } catch {}
        };
        const tap = new TransformStream({
          transform(chunk, controller) {
            if (chunk && chunk.byteLength) {
              if (isSse) {
                const text = decoder.decode(chunk, { stream: true });
                if (text) {
                  const parts = text.split('\\n');
                  if (parts.length === 1) {
                    if (!lineOversized) {
                      lineBuffer += parts[0];
                      if (lineBuffer.length > maxUsageLineChars) { lineBuffer = ''; lineOversized = true; }
                    }
                  } else {
                    if (!lineOversized) parseSseLine(lineBuffer + parts[0]);
                    lineBuffer = '';
                    lineOversized = false;
                    for (let i = 1; i < parts.length - 1; i++) parseSseLine(parts[i]);
                    const tail = parts[parts.length - 1];
                    if (tail.length > maxUsageLineChars) lineOversized = true;
                    else lineBuffer = tail;
                  }
                }
              } else if (!jsonOversized) {
                jsonBytes += chunk.byteLength;
                if (jsonBytes > maxUsageJsonBytes) {
                  jsonOversized = true;
                  jsonParts.length = 0;
                } else {
                  jsonParts.push(decoder.decode(chunk, { stream: true }));
                }
              }
            }
            controller.enqueue(chunk);
          },
          flush() {
            const remaining = decoder.decode();
            if (isSse) {
              if (!lineOversized) {
                const full = lineBuffer + remaining;
                if (full) {
                  for (const part of full.split('\\n')) parseSseLine(part);
                }
              }
              emit();
            } else if (!jsonOversized && (jsonParts.length || remaining)) {
              try {
                extractWireUsage(JSON.parse(jsonParts.join('') + remaining), state);
                emit();
              } catch {}
            }
          }
        });
        const headers = new Headers(response.headers);
        headers.delete('content-encoding');
        headers.delete('content-length');
        return new Response(response.body.pipeThrough(tap), { status: response.status, statusText: response.statusText, headers });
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
      const properties = event?.properties;
      if (!fetchEmittedUsage) {
        if (event?.type === 'message.part.updated' && properties?.part?.type === 'step-finish') {
          const part = properties.part;
          const key = part.id ? 'part:' + part.id : '';
          if (!key || !reportedEvents.has(key)) {
            const usage = extractEventTokens(part.tokens);
            if (usage && reportUsage(usage)) {
              if (key) reportedEvents.add(key);
              fetchEmittedUsage = true;
            }
          }
        } else if (event?.type === 'message.updated' && properties?.info?.role === 'assistant' && properties.info.time?.completed) {
          const info = properties.info;
          const key = info.id ? 'msg:' + info.id : '';
          if (!key || !reportedEvents.has(key)) {
            const usage = extractEventTokens(info.tokens);
            if (usage && reportUsage(usage)) {
              if (key) reportedEvents.add(key);
              fetchEmittedUsage = true;
            }
          }
        }
      }
      const status = properties?.status;
      if (event?.type === 'session.status' && status?.type === 'idle' && received?.statusCode < 400) {
        report('GRUNT_ACP_HTTP_' + received.statusCode);
        return;
      }
      const retry = event?.type === 'session.status' && status?.type === 'retry';
      if (event?.type !== 'session.error' && !retry) return;
      const error = properties?.error;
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
