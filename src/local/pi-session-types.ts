import type { PiReceipts } from './pi-receipts.js';

export type RuntimeEntry = Record<string, unknown>;
export interface PiSessionContext {
  cwd: string;
  model?: { provider: string; baseUrl?: string; input?: string[] };
  sessionManager?: {
    getBranch?: Extract<ConstructorParameters<typeof PiReceipts>[0], () => unknown>;
    getEntries?: () => RuntimeEntry[];
    getSessionDir?: () => string | undefined;
    getSessionFile?: () => string | undefined;
    getSessionId?: () => string | undefined;
  };
  modelRegistry?: { find?: (provider: string, model: string) => { baseUrl?: string } | undefined };
  signal?: AbortSignal;
  hasPendingMessages?: () => boolean;
  getContextUsage?: () => { tokens?: number } | undefined;
}
export interface PiAgentMessage {
  role: string;
  provider?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: unknown;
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
