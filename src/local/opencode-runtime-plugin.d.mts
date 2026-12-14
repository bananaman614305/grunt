import type { UsageCounts } from './source-contract.js';

export interface OpenCodeWireUsageState {
  anthropicInput?: number;
  anthropicCached?: number;
  anthropicOutput?: number;
  usage?: UsageCounts;
}

export interface OpenCodeJsonScannerResult {
  type?: string;
  usage?: unknown;
  usageMetadata?: unknown;
  response?: {
    usage?: unknown;
    usageMetadata?: unknown;
  };
}

export interface OpenCodeResponsePrefix {
  text: string;
  json: Record<string, unknown> | undefined;
  complete: boolean;
  isJsonContentType: boolean;
  cancel(): Promise<void>;
  toStream(): ReadableStream<Uint8Array> | null;
}

export interface OpenCodeErrorDetail {
  loc: string[];
  type: string | undefined;
  msg: string | undefined;
}

export interface OpenCodeErrorFields {
  isJsonObject: boolean;
  malformed?: boolean;
  param?: string | undefined;
  messages: string[];
  details: OpenCodeErrorDetail[];
  types: string[];
}

export interface OpenCodePluginConfig {
  provider: {
    opencode: {
      options?: {
        fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      };
    };
  };
}

export interface OpenCodeRuntimePluginInstance {
  config(config: OpenCodePluginConfig): void;
  'tool.execute.before'(input: { tool: string }): void;
  'tool.execute.after'(input: { tool: string }): void;
  event(input: { event?: Record<string, unknown> }): void;
}

export interface OpenCodeRuntimePluginOptions {
  directory?: string | undefined;
  report?: ((line: string) => void) | undefined;
  fetcher?: typeof fetch | undefined;
  nativeToolNames?: ReadonlySet<string> | undefined;
  writeReady?: boolean | undefined;
}

export interface OpenCodeRuntimeHelpers {
  readonly ACP_NATIVE_TOOL_NAMES: string[];
  readonly OPENCODE_RUNTIME_READY_FILE: string;
  nonNegInt(value: unknown): number | undefined;
  formatAcpUsageLine(usage: Partial<UsageCounts> | undefined, reqId?: unknown): string | undefined;
  reportUsage(
    usage: Partial<UsageCounts> | undefined,
    reqId?: unknown,
    report?: (line: string) => void
  ): boolean;
  extractWireUsage(obj: unknown, state: OpenCodeWireUsageState): void;
  extractEventTokens(tokens: unknown): UsageCounts | undefined;
  createJsonScanner(): {
    write(chunk: string): void;
    result(): OpenCodeJsonScannerResult | undefined;
  };
  peekPrefix(response: Response, maxBytes: number): Promise<OpenCodeResponsePrefix>;
  extractJsonErrorFieldsFromObject(obj: Record<string, unknown>): OpenCodeErrorFields;
  extractJsonErrorFields(text: string): OpenCodeErrorFields;
  isStreamOptionsRejection(
    prefix: Pick<OpenCodeResponsePrefix, 'text' | 'json' | 'complete' | 'isJsonContentType'>
  ): boolean;
}

declare function createOpenCodeRuntimePlugin(
  options?: OpenCodeRuntimePluginOptions
): Promise<OpenCodeRuntimePluginInstance>;

export default createOpenCodeRuntimePlugin;
