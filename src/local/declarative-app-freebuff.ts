import type { DeclarativeAppAdapter } from '../registry.js';
import type { ProviderPtyTurnContext, ProviderRuntimeHook } from './declarative-app-hook.js';
import { FREEBUFF_CLIENT_VERSION, prepareFreebuffClient, withFreebuffBridge } from './freebuff-client.js';
import { PromptPolicyRefusal } from './provider-error.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';

export function hasFreebuffCliRefusal(text: string): boolean {
  return /\bfree mode is only available through the freebuff CLI\b/i.test(text);
}

// Freebuff's pinned npm release runs as a patched client whose local tools reach the caller.
export function usesFreebuffClientRoute(adapter: DeclarativeAppAdapter): boolean {
  const { execution, installer, transport } = adapter.declarativeApp;
  return adapter.id === 'freebuff-cli' && execution === 'inference' && installer.type === 'npm' && installer.package === 'freebuff'
    && installer.version === FREEBUFF_CLIENT_VERSION && transport.type === 'pty-tui';
}

export function usesFreebuffClientTools(adapter: DeclarativeAppAdapter, request: ModelRequest): boolean {
  const proxy = adapter.declarativeApp.mcpToolProxy;
  return typeof proxy === 'object' && proxy.type === 'freebuff-client' && request.tools.length > 0;
}

export const freebuffRuntimeHook: ProviderRuntimeHook = {
  id: 'freebuff-cli',
  augmentAdapter(adapter) {
    if (usesFreebuffClientRoute(adapter)) {
      adapter.declarativeApp.mcpToolProxy ??= { type: 'freebuff-client' };
    }
  },
  classifyCliError(id, sample) {
    return hasFreebuffCliRefusal(sample) ? new PromptPolicyRefusal(`${id} refused the prompt`) : undefined;
  },
  prepareTurn({ adapter, request }) {
    if (!usesFreebuffClientTools(adapter, request)) return undefined;
    // The patched Freebuff bundle loads AGENTS.md as project context, so it keeps the
    // neutral sandbox; its client tools still run in the client's directory.
    // Text-only requests launch stock Freebuff, which keeps the cwd note.
    return {
      includeRequestCwd: false,
      isolatedSessionHome: false,
      runMcpTurn: (ctx: ProviderPtyTurnContext) => ctx.startNativeMcpSession(async (endpoint, lifetime) => {
        const client = await prepareFreebuffClient({
          home: ctx.paths.home,
          pkg: ctx.paths.pkg,
          visiblePkg: ctx.visiblePkg
        }).catch((error: unknown) => {
          throw new SourceError('not_installed', `${ctx.appId}: ${error instanceof Error ? error.message : 'client tools are unavailable'}`);
        });
        const text = await withFreebuffBridge(endpoint, ctx.visibleWork, lifetime, bridgeEnv =>
          ctx.execTui({
            signal: lifetime,
            prompt: ctx.prompt,
            args: [client.bundle, ...ctx.transport.args],
            env: bridgeEnv
          })
        );
        return { text, free: true, ...(ctx.adapter.model ? { servedModel: ctx.adapter.model } : {}) };
      })
    };
  }
};
