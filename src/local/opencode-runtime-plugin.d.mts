import type { UsageCounts } from './source-contract.js';

export declare const ACP_NATIVE_TOOL_NAMES: string[];
export declare const OPENCODE_RUNTIME_READY_FILE: string;

export declare function nonNegInt(value: unknown): number | undefined;
export declare function formatAcpUsageLine(usage: Partial<UsageCounts> | undefined, reqId?: unknown): string | undefined;
export declare function reportUsage(
  usage: Partial<UsageCounts> | undefined,
  reqId?: unknown,
  report?: (line: string) => void
): boolean;

export interface OpenCodeWireUsageState {
  anthropicInput?: number;
  anthropicCached?: number;
  anthropicOutput?: number;
  usage?: UsageCounts;
}

export declare function extractWireUsage(obj: unknown, state: OpenCodeWireUsageState): void;
export declare function extractEventTokens(tokens: unknown): UsageCounts | undefined;

export interface OpenCodeJsonScannerResult {
  type?: string;
  usage?: unknown;
  usageMetadata?: unknown;
  response?: {
    usage?: unknown;
    usageMetadata?: unknown;
  };
}

export declare function createJsonScanner(): {
  write(chunk: string): void;
  result(): OpenCodeJsonScannerResult | undefined;
};

export interface OpenCodeResponsePrefix {
  text: string;
  json: Record<string, unknown> | undefined;
  complete: boolean;
  isJsonContentType: boolean;
  cancel(): Promise<void>;
  toStream(): ReadableStream<Uint8Array> | null;
}

export declare function peekPrefix(response: Response, maxBytes: number): Promise<OpenCodeResponsePrefix>;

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

export declare function extractJsonErrorFieldsFromObject(obj: Record<string, unknown>): OpenCodeErrorFields;
export declare function extractJsonErrorFields(text: string): OpenCodeErrorFields;
export declare function isStreamOptionsRejection(prefix: Pick<OpenCodeResponsePrefix, 'text' | 'json' | 'complete' | 'isJsonContentType'>): boolean;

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

export declare function createOpenCodeRuntimePlugin(
  options?: OpenCodeRuntimePluginOptions
): Promise<OpenCodeRuntimePluginInstance>;

export default createOpenCodeRuntimePlugin;
