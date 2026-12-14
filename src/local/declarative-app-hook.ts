import type { DeclarativeAppAdapter, DeclarativeAppTransport } from '../registry.js';
import type { AppSandboxPaths, SandboxBackend, SandboxMountSpec } from './app-sandbox.js';
import type { McpToolEndpoint, McpToolProxyOptions, NativeToolEndpoint } from './mcp-tool-proxy.js';
import type { Completion, ModelRequest, SourceError, UsageCounts } from './source-contract.js';

export type PtyTransportConfig = Extract<DeclarativeAppTransport, { type: 'pty-tui' }>;

export interface TuiExecutionOptions {
  signal: AbortSignal;
  prompt: string;
  args?: readonly string[] | undefined;
  env?: Record<string, string> | undefined;
}

export interface ProviderPtyTurnContext {
  readonly appId: string;
  readonly adapter: DeclarativeAppAdapter;
  readonly transport: PtyTransportConfig;
  readonly request: ModelRequest;
  readonly paths: AppSandboxPaths;
  readonly reqDir: string;
  readonly visibleWork: string;
  readonly visiblePkg: string;
  readonly backend: SandboxBackend;
  readonly spec: SandboxMountSpec;
  readonly program: string;
  readonly prompt: string;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  execTui(options: TuiExecutionOptions): Promise<string>;
  startHttpMcpSession(launch: (endpoint: McpToolEndpoint, lifetime: AbortSignal) => Promise<Completion>): Promise<Completion>;
  startNativeMcpSession(launch: (endpoint: NativeToolEndpoint, lifetime: AbortSignal) => Promise<Completion>): Promise<Completion>;
}

export interface PreparedProviderTurn {
  includeRequestCwd?: boolean | undefined;
  isolatedSessionHome?: boolean | undefined;
  replayHistory?: boolean | undefined;
  runMcpTurn?: ((context: ProviderPtyTurnContext) => Promise<Completion>) | undefined;
  runPlainTurn?: ((context: ProviderPtyTurnContext) => Promise<{ text: string; usage?: UsageCounts | undefined }>) | undefined;
}

export interface ProviderRuntimeHook {
  readonly id: string;
  mcpProxyOptions?(appId: string): McpToolProxyOptions | undefined;
  augmentAdapter?(adapter: DeclarativeAppAdapter): void;
  replaysHistory?(adapter: DeclarativeAppAdapter): boolean;
  classifyCliError?(id: string, sample: string): SourceError | undefined;
  prepareTurn?(options: {
    adapter: DeclarativeAppAdapter;
    request: ModelRequest;
    prompt?: string | undefined;
  }): PreparedProviderTurn | undefined;
}
