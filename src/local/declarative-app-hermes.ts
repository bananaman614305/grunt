import { rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { DeclarativeAppAdapter } from '../registry.js';
import { SANDBOX_HOME, createAppHomeTempDir } from './app-sandbox.js';
import type { AppSandboxPaths, SandboxBackend } from './app-sandbox.js';
import { cliConversation, withCliToolChoice } from './cli-tool-choice.js';
import type { CliConversation } from './cli-tool-choice.js';
import type { ProviderPtyTurnContext, ProviderRuntimeHook } from './declarative-app-hook.js';
import { HERMES_MCP_TOOL_PREFIX, withHermesProfileConfig } from './mcp-tool-proxy.js';
import type { McpToolEndpoint } from './mcp-tool-proxy.js';
import { terminalPasteText } from './multiplexer.js';
import { addUsageCounts } from './source-contract.js';
import type { UsageCounts } from './source-contract.js';

export const HERMES_FREE_MODEL = 'upstage/solar-mini-4-5:free';
export const HERMES_NOUS_API = 'https://inference-api.nousresearch.com/v1';
const HERMES_PACKAGE = 'hermes-agent';

export function usesHermesNousRoute(adapter: DeclarativeAppAdapter): boolean {
  const { installer, transport } = adapter.declarativeApp;
  return adapter.id === 'hermes' && adapter.model === HERMES_FREE_MODEL && installer.type === 'uv' && (installer.package === HERMES_PACKAGE || installer.package === `${HERMES_PACKAGE}[mcp]`)
    && transport.type === 'pty-tui' && transport.args.some((arg, index) => arg === '--provider' && transport.args[index + 1] === 'nous')
    && transport.args.at(-2) === '--toolsets' && transport.args.at(-1) === 'none';
}

/** Hermes names its sandbox directory in its native system prompt even with rules disabled; show the request directory instead. */
export function restoreHermesWorkingDirectory(sandbox: string, request: string) {
  const sandboxLine = `Current working directory: ${sandbox}`;
  return (messages: unknown[]) => {
    for (const value of messages) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const message = value as Record<string, unknown>;
      if (message.role === 'system' && typeof message.content === 'string') {
        message.content = message.content.split('\n').map(line => line === sandboxLine
          ? `Current working directory: ${request}` : line).join('\n');
      }
    }
  };
}

export function withHermesInference<T>(
  requestCwd: string,
  visibleWork: string,
  signal: AbortSignal,
  run: (apiBase: string) => Promise<T>,
  options?: { endpoint?: McpToolEndpoint; conversation?: CliConversation | undefined; onUsage?: (usage: UsageCounts) => void }
): Promise<T> {
  const { endpoint, conversation, onUsage } = options ?? {};
  return withCliToolChoice({
    upstreamBase: HERMES_NOUS_API,
    label: 'Hermes',
    model: HERMES_FREE_MODEL,
    toolNames: endpoint?.tools ?? [],
    expectedTool: () => endpoint?.expectedTool(),
    ...(endpoint ? {
      liveness: endpoint.liveness,
      onUsage: usage => endpoint.recordUsage(usage),
      ...(endpoint.beginUsage ? { beginUsage: () => endpoint.beginUsage!() } : {})
    } : onUsage ? { onUsage } : {}),
    wireName: name => HERMES_MCP_TOOL_PREFIX + name,
    conversation,
    ...(requestCwd === visibleWork ? {} : { rewriteMessages: restoreHermesWorkingDirectory(visibleWork, requestCwd) })
  }, signal, run);
}

export async function withHermesProfile<T>(
  adapter: DeclarativeAppAdapter,
  paths: AppSandboxPaths,
  backend: SandboxBackend,
  signal: AbortSignal,
  run: (env: Record<string, string>, signal: AbortSignal) => Promise<T>,
  endpoint?: McpToolEndpoint
): Promise<T> {
  const profile = await createAppHomeTempDir(paths.home, '.hermes/profiles/grunt-');
  const visibleHome = backend.kind === 'bwrap' ? SANDBOX_HOME : paths.home;
  const env = { HERMES_HOME: join(visibleHome, relative(paths.home, profile)) };
  try {
    return await withHermesProfileConfig(
      profile,
      adapter.declarativeApp.seedFiles?.['.hermes/config.yaml'] ?? '',
      signal,
      runSignal => run(env, runSignal),
      endpoint
    );
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}

export const hermesRuntimeHook: ProviderRuntimeHook = {
  id: 'hermes',
  mcpProxyOptions(appId) {
    if (appId !== 'hermes') return undefined;
    return {
      identifierToolNames: true,
      strictToolChoice: true,
      providerSelectsTools: true,
      maxToolNameLength: 64 - HERMES_MCP_TOOL_PREFIX.length
    };
  },
  augmentAdapter(adapter) {
    // Keep the existing registry recipe readable by installed daemons. This
    // runtime installs Hermes with its MCP extra and supplies the native MCP
    // profile for its pinned Nous route.
    const { installer } = adapter.declarativeApp;
    if (installer.type === 'uv' && installer.package === HERMES_PACKAGE) installer.package = `${HERMES_PACKAGE}[mcp]`;
    if (usesHermesNousRoute(adapter)) {
      adapter.declarativeApp.mcpToolProxy ??= { type: 'hermes-profile' };
    }
  },
  replaysHistory(adapter) {
    return usesHermesNousRoute(adapter);
  },
  prepareTurn({ adapter, request, prompt }) {
    const nous = usesHermesNousRoute(adapter);
    const proxy = adapter.declarativeApp.mcpToolProxy;
    const hermesMcp = typeof proxy === 'object' && proxy.type === 'hermes-profile' && request.tools.length > 0;
    if (!nous && !hermesMcp) return undefined;

    // The PTY receives only a marker for text it cannot paste verbatim.
    // The Nous request restores the original text before upstream inference.
    const conversation = nous && prompt !== undefined
      ? cliConversation(request, prompt, terminalPasteText(prompt) !== prompt)
      : undefined;

    return {
      // Request-local Hermes profiles keep sessions and MCP configuration separate.
      isolatedSessionHome: hermesMcp,
      replayHistory: nous,
      ...(hermesMcp ? {
        runMcpTurn: (ctx: ProviderPtyTurnContext) => ctx.startHttpMcpSession(async (endpoint, lifetime) => {
          const mcpArgs = [...ctx.transport.args.slice(0, -1), 'mcp-grunt'];
          const tuiPrompt = conversation?.marker ?? ctx.prompt;
          const text = await withHermesProfile(ctx.adapter, ctx.paths, ctx.backend, lifetime, (env, runSignal) => {
            if (!nous) {
              return ctx.execTui({ signal: runSignal, prompt: tuiPrompt, env, args: mcpArgs });
            }
            return withHermesInference(
              ctx.request.cwd,
              ctx.visibleWork,
              runSignal,
              apiBase => ctx.execTui({
                signal: runSignal,
                prompt: tuiPrompt,
                env: { ...env, NOUS_INFERENCE_BASE_URL: apiBase },
                args: mcpArgs
              }),
              { endpoint, conversation }
            );
          }, endpoint);
          return { text, free: true, ...(ctx.adapter.model ? { servedModel: ctx.adapter.model } : {}) };
        })
      } : {}),
      ...(nous && !hermesMcp ? {
        runPlainTurn: async (ctx: ProviderPtyTurnContext) => {
          let observedUsage: UsageCounts | undefined;
          if (conversation) {
            // Use the pinned request-local profile so installed preferences do
            // not change the model that receives the restored prompt.
            const text = await withHermesProfile(ctx.adapter, ctx.paths, ctx.backend, ctx.signal, (env, runSignal) =>
              withHermesInference(
                ctx.request.cwd,
                ctx.visibleWork,
                runSignal,
                apiBase => ctx.execTui({
                  signal: runSignal,
                  prompt: conversation.marker,
                  env: { ...env, NOUS_INFERENCE_BASE_URL: apiBase }
                }),
                {
                  conversation,
                  onUsage: usage => { observedUsage = addUsageCounts(observedUsage, usage); }
                }
              )
            );
            return { text, ...(observedUsage ? { usage: observedUsage } : {}) };
          }
          const text = await withHermesInference(
            ctx.request.cwd,
            ctx.visibleWork,
            ctx.signal,
            apiBase => ctx.execTui({
              signal: ctx.signal,
              prompt: ctx.prompt,
              env: { NOUS_INFERENCE_BASE_URL: apiBase }
            }),
            {
              onUsage: usage => { observedUsage = addUsageCounts(observedUsage, usage); }
            }
          );
          return { text, ...(observedUsage ? { usage: observedUsage } : {}) };
        }
      } : {})
    };
  }
};
