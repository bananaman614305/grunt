import type { ValidateFunction } from 'ajv';
import { millionSeekFunctionTools, millionSeekHistory, millionSeekReply } from './millionseek-tools.js';
import { asRecord } from './plain-object.js';
import type { Completion, Message, ModelRequest, ReasoningEffort, Tool } from './source-contract.js';

export interface VerifiedDeclarativeVaultHosts {
  readonly apiHost: string;
  readonly signupHost: string;
  readonly extra: readonly string[];
}

export interface DeclarativeStreamQuirks {
  readonly strictToolArgs?: boolean;
  readonly allowEmptyFinishReason?: boolean;
  readonly allowPostDoneMetadata?: boolean;
}

export interface DeclarativeQuirks {
  readonly acceptanceTimeoutMs?: number;
  readonly namedToolChoiceAsRequired?: boolean;
  readonly verifiedVaultHosts?: VerifiedDeclarativeVaultHosts;
  readonly orcaRouteHeader?: boolean;
  readonly recoverOn401?: boolean;
  readonly allowCustomTools?: boolean;
  readonly verifyToolSchema?: boolean;
  readonly toolCalls?: 'unique' | 'strict';
  readonly disableClientStream?: boolean;
  readonly stream?: DeclarativeStreamQuirks;
  readonly translateTools?: (tools: readonly Tool[]) => Tool[];
  readonly namedChoiceAsRequired?: (request: ModelRequest, clientTools: readonly Tool[]) => boolean;
  readonly preserveReasoningHistory?: (request: ModelRequest, selectedTools: readonly Tool[]) => boolean;
  readonly translateHistory?: (messages: readonly Message[], request: ModelRequest) => Message[];
  readonly translateReply?: (reply: Completion, request: ModelRequest, validators: ReadonlyMap<string, ValidateFunction>) => Completion;
  readonly extraBody?: (request: ModelRequest, effort: ReasoningEffort | undefined) => Record<string, unknown> | undefined;
}

function isExaoneToolTurn(request: ModelRequest): boolean {
  return request.tools.length > 0
    || request.messages.some(message => message.role === 'tool' || Boolean(message.tool_calls?.length));
}

const DEFAULT_QUIRKS: DeclarativeQuirks = {};

// Cohesive provider quirks table keeping registry/adapters.json schema unchanged
// for v9-published feed compatibility while keeping DeclarativeApi provider-agnostic.
const DECLARATIVE_QUIRKS: Readonly<Record<string, DeclarativeQuirks>> = {
  millionseek: {
    // MillionSeek queues for 16–18 s even on tiny requests. Large prompts need
    // time to clear the queue and prefill before the HTTP stream is accepted.
    acceptanceTimeoutMs: 120_000,
    recoverOn401: true,
    allowCustomTools: true,
    verifyToolSchema: true,
    toolCalls: 'unique',
    disableClientStream: true,
    stream: { strictToolArgs: false, allowEmptyFinishReason: true, allowPostDoneMetadata: true },
    translateTools: millionSeekFunctionTools,
    // MillionSeek can ignore a named choice whose name is absent from its
    // OpenCode catalog. Send the selected client schema alone in required mode.
    namedChoiceAsRequired: (request, clientTools) => request.expectedFunctionCall?.name !== undefined
      && clientTools.some(tool => asRecord(tool.function)?.name === request.expectedFunctionCall?.name),
    // DeepSeek uses prior reasoning to continue tool turns when tools are present.
    preserveReasoningHistory: (request, selectedTools) => selectedTools.length > 0
      || request.messages.some(message => message.role === 'tool'),
    translateHistory: millionSeekHistory,
    translateReply: millionSeekReply
  },
  exaone: {
    // Exact extra Squire vault allowed_hosts verified during live provider trials
    // when a provider's signup host is a subdomain or key creation occurs on a
    // second verified provider host. Never infer shared parent domains.
    verifiedVaultHosts: {
      apiHost: 'api.exaone.ai',
      signupHost: 'id.exaone.ai',
      extra: ['docs.exaone.ai', '*.exaone.ai']
    },
    // EXAONE's tool continuations use prior reasoning and its catalog's
    // low/high/max effort vocabulary. A single tool plus required expresses a
    // named choice even when the upstream ignores the named choice object.
    namedChoiceAsRequired: request => isExaoneToolTurn(request),
    preserveReasoningHistory: request => isExaoneToolTurn(request),
    extraBody: (request, effort) => isExaoneToolTurn(request) ? {
      reasoning_effort: effort === 'max' || effort === 'xhigh' ? 'max' : effort === 'high' || effort === 'medium' ? 'high' : 'low',
      chat_template_kwargs: { preserve_thinking: true },
      parallel_tool_calls: false
    } : undefined
  },
  cloudflare: {
    // Workers AI Gemma may ignore a named choice object. Its required mode can
    // enforce the same choice with just the selected function.
    namedToolChoiceAsRequired: true
  },
  orcarouter: {
    verifiedVaultHosts: {
      apiHost: 'api.orcarouter.ai',
      signupHost: 'www.orcarouter.ai',
      extra: ['*.orcarouter.ai']
    },
    orcaRouteHeader: true
  }
};

export function declarativeQuirks(adapterId: string): DeclarativeQuirks {
  return Object.hasOwn(DECLARATIVE_QUIRKS, adapterId) ? DECLARATIVE_QUIRKS[adapterId]! : DEFAULT_QUIRKS;
}

export function matchesDeclarativeModel(adapterId: string, returned: unknown, expected: string, headers?: Headers): boolean {
  if (typeof returned !== 'string' || !returned) return false;
  if (returned === expected) return true;
  if (!declarativeQuirks(adapterId).orcaRouteHeader) return false;
  // OrcaRouter echoes the upstream vendor's bare model ID in JSON while
  // attesting the exact routed free model with zero fallback via header.
  const route = headers?.get('x-orca-route');
  if (!route) return false;
  const fields = route.split(';').map(part => part.trim());
  const field = (name: string) => fields.find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  return field('model') === expected && field('fallback') === '0'
    && returned === expected.replace(/^[^/]+\//, '').replace(/(?::free|-free)$/i, '');
}

export function isDeclarativeAllowedHost(adapterId: string, host: string, apiHost: string, signupHost: string): boolean {
  const normalized = host.toLowerCase();
  const normalizedApi = apiHost.toLowerCase();
  const normalizedSignup = signupHost.toLowerCase();
  if (normalized === normalizedApi || normalized === normalizedSignup || normalized === `*.${normalizedSignup}`) {
    return true;
  }
  const verified = declarativeQuirks(adapterId).verifiedVaultHosts;
  return !!verified
    && verified.apiHost === normalizedApi
    && verified.signupHost === normalizedSignup
    && verified.extra.includes(normalized);
}
