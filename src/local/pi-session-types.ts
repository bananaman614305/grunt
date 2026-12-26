import type { PiReceipts } from './pi-receipts.js';

export type RuntimeEntry = Record<string, unknown>;
export interface PiUiContext {
  notify?: (message: string, type?: 'info' | 'warning' | 'error') => void;
  setWorkingMessage?: (message?: string) => void;
}
export interface PiSessionContext {
  cwd: string;
  model?: { provider: string; id?: string; api?: string; baseUrl?: string; input?: string[]; contextWindow?: number; maxTokens?: number };
  sessionManager?: {
    getBranch?: Extract<ConstructorParameters<typeof PiReceipts>[0], () => unknown>;
    getEntries?: () => RuntimeEntry[];
    getSessionDir?: () => string | undefined;
    getSessionFile?: () => string | undefined;
    getSessionId?: () => string | undefined;
  };
  modelRegistry?: {
    find?: (provider: string, model: string) => { baseUrl?: string } | undefined;
    getProvider?: (provider: string) => unknown;
  };
  ui?: PiUiContext;
  signal?: AbortSignal;
  hasPendingMessages?: () => boolean;
  getContextUsage?: () => { tokens?: number } | undefined;
}
export interface PiAgentMessage {
  role: string;
  provider?: string;
  model?: string;
  api?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: unknown;
  timestamp?: number;
  usage?: unknown;
}
export interface PiStreamModel {
  provider: string;
  id?: string;
  api?: string;
  baseUrl?: string;
}
export interface PiStreamContext {
  messages?: PiAgentMessage[];
  systemPrompt?: string;
  tools?: unknown[];
}
export interface PiStreamOptions extends Record<string, unknown> {
  signal?: AbortSignal;
  sessionId?: string;
}
export type PiStreamEvent =
  | { type: 'start'; partial: PiAgentMessage }
  | { type: 'done'; reason: string; message: PiAgentMessage }
  | { type: 'error'; reason: 'error' | 'aborted'; error: PiAgentMessage }
  | { type: string; partial?: PiAgentMessage; [key: string]: unknown };
export interface PiAssistantMessageEventStream extends AsyncIterable<PiStreamEvent> {
  push: (event: PiStreamEvent) => void;
  end: (result?: PiAgentMessage) => void;
  result?: () => Promise<PiAgentMessage>;
}
export type PiStreamSimpleFn = (
  model: PiStreamModel,
  context: PiStreamContext,
  options?: PiStreamOptions
) => PiAssistantMessageEventStream;
export interface PiAiModule {
  isContextOverflow?: (message: PiAgentMessage, contextWindow?: number) => boolean;
  isRecoverableLength?: (message: PiAgentMessage, maxTokens: number) => boolean;
  isRetryableAssistantError?: (message: PiAgentMessage) => boolean;
  createAssistantMessageEventStream?: () => PiAssistantMessageEventStream;
  getApiProvider?: (api: string) => { streamSimple?: PiStreamSimpleFn } | undefined;
  openAICompletionsApi?: () => { streamSimple?: PiStreamSimpleFn } | undefined;
  streamSimpleOpenAICompletions?: PiStreamSimpleFn;
  streamSimple?: PiStreamSimpleFn;
}
export interface PiSessionStartEvent { reason?: string }

export interface PiToolHookEvents {
  session_start: [event: PiSessionStartEvent, ctx: PiSessionContext];
  model_select: [event: { model: PiSessionContext['model'] }, ctx?: PiSessionContext];
}

export interface PiRuntimeTools {
  getActiveTools?: () => string[];
  getAllTools?: () => RuntimeEntry[];
}
