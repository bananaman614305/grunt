import type { DeclarativeAppAdapter, DeclarativeAppInstaller } from '../registry.js';
import type { CustomAppInstaller } from './app-sandbox.js';
import { freebuffRuntimeHook } from './declarative-app-freebuff.js';
import { hermesRuntimeHook } from './declarative-app-hermes.js';
import type { ProviderRuntimeHook } from './declarative-app-hook.js';
import type { McpToolProxyOptions } from './mcp-tool-proxy.js';

export const DEFAULT_PROVIDER_RUNTIME_HOOKS: readonly ProviderRuntimeHook[] = [
  hermesRuntimeHook,
  freebuffRuntimeHook
];

export function runtimeMcpProxyOptions(id: string, hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS): McpToolProxyOptions | undefined {
  for (const hook of hooks) {
    const options = hook.mcpProxyOptions?.(id);
    if (options) return options;
  }
  return undefined;
}

export function augmentAdapter(adapter: DeclarativeAppAdapter, hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS): DeclarativeAppAdapter {
  for (const hook of hooks) hook.augmentAdapter?.(adapter);
  return adapter;
}

export function replaysHistory(adapter: DeclarativeAppAdapter, hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS): boolean {
  return hooks.some(hook => hook.replaysHistory?.(adapter) === true);
}

export function runtimeCustomInstaller(installer: DeclarativeAppInstaller, hooks: readonly ProviderRuntimeHook[] = DEFAULT_PROVIDER_RUNTIME_HOOKS): CustomAppInstaller | undefined {
  for (const hook of hooks) {
    const custom = hook.customInstaller?.(installer);
    if (custom) return custom;
  }
  return undefined;
}
