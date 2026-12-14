import type { DeclarativeAppAdapter, DeclarativeAppInstaller, DeclarativeAppTransport } from '../registry.js';
import type { AppSandboxPaths, CustomAppInstaller, SandboxBackend, SandboxMountSpec } from './app-sandbox.js';
import type { McpToolEndpoint, McpToolProxyOptions, NativeToolEndpoint } from './mcp-tool-proxy.js';
import type { Completion, ModelRequest, SourceError, UsageCounts } from './source-contract.js';

// Building blocks for terminal status-line patterns. A status line may sit inside a box (│ ... │), may start with
// a warning sign or an "error:"/"status:" label, and a long banner may wrap across lines.
export const MODAL_LINE_START = String.raw`^\s*(?:│\s*)?`;
export const MODAL_LINE_END = String.raw`(?:\s*│)?\s*$`;
export const EXPLICIT_STATUS_START = `${MODAL_LINE_START}(?:⚠\\s*|error:\\s+|status:\\s+)`;
export const OPTIONAL_STATUS_START = `${MODAL_LINE_START}(?:⚠\\s*)?(?:(?:error|status):\\s*)?`;
export const WRAPPED_GAP = String.raw`(?:\s*│?\s*\n\s*│?\s*|\s+)`;

/**
 * Screen text one TUI app prints, so the generic live-screen classifier can tell the app's own chrome and status
 * banners from assistant output. Patterns must not use the g or y flag.
 */
export interface PtyScreenPatterns {
  /** Whole lines of the app's own chrome (title, composer hints) to ignore outside status panels. */
  readonly chromeLines?: readonly RegExp[] | undefined;
  /** Tested against the whole screen: a match means the composer is still showing, so no modal has taken over. */
  readonly activeComposer?: readonly RegExp[] | undefined;
  /** Lines that are a status banner on their own. */
  readonly statusLines?: readonly RegExp[] | undefined;
  /** Lines that may accompany a login modal. */
  readonly loginModalLines?: readonly RegExp[] | undefined;
  /** Banners that mean the saved login is invalid. They count as logged out and allow a modal login prompt. */
  readonly invalidKeyBanners?: readonly RegExp[] | undefined;
  /** Banners that mean the app refused the request. */
  readonly refusalBanners?: readonly RegExp[] | undefined;
}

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
  /** An installer that replaces the generic one for this app's installer spec. */
  customInstaller?(installer: DeclarativeAppInstaller): CustomAppInstaller | undefined;
  classifyCliError?(id: string, sample: string): SourceError | undefined;
  readonly ptyScreen?: PtyScreenPatterns | undefined;
  prepareTurn?(options: {
    adapter: DeclarativeAppAdapter;
    request: ModelRequest;
    prompt?: string | undefined;
  }): PreparedProviderTurn | undefined;
}
