import { randomUUID } from 'node:crypto';
import { FreeApi } from './free-api.js';
import type { ModelRequest, ToolCall } from './source.js';

type SignedToolCall = ToolCall & { extra_content?: { google?: { thought_signature?: unknown } } };
const MAX_SIGNATURES = 256;
const MAX_SIGNATURE_LENGTH = 64 * 1024;

export class GeminiApi extends FreeApi {
  // Grunt's three client APIs all preserve tool IDs. Keep the provider's opaque
  // signature in memory so clients can replay the call through any of them.
  private signatures = new Map<string, { id: string; signature: string }>();

  constructor(options: ConstructorParameters<typeof FreeApi>[1]) {
    // Gemini's upstream SSE can omit the tool-call fragment index. Grunt can
    // still send a streamed client response from the complete upstream reply.
    super('gemini', { ...options, allowStream: false });
  }

  private restore(call: ToolCall): SignedToolCall {
    const saved = this.signatures.get(call.id);
    return saved ? { ...call, id: saved.id, extra_content: { google: { thought_signature: saved.signature } } } : call;
  }

  private remember({ extra_content, ...call }: SignedToolCall): ToolCall {
    const signature = extra_content?.google?.thought_signature;
    if (typeof signature !== 'string' || !signature.length || signature.length > MAX_SIGNATURE_LENGTH) return call;
    const id = `call_grunt_${randomUUID()}`;
    if (this.signatures.size >= MAX_SIGNATURES) this.signatures.delete(this.signatures.keys().next().value!);
    this.signatures.set(id, { id: call.id, signature });
    return { ...call, id };
  }

  override async complete(request: ModelRequest, caller: AbortSignal, output?: () => void) {
    const messages = request.messages.map(message => {
      const saved = message.tool_call_id && this.signatures.get(message.tool_call_id);
      if (saved) return { ...message, tool_call_id: saved.id };
      if (Array.isArray(message.tool_calls)) return { ...message, tool_calls: message.tool_calls.map(call => this.restore(call)) };
      return message;
    });
    const result = await super.complete({ ...request, messages }, caller, output);
    if (result.calls) result.calls = result.calls.map(call => this.remember(call));
    return result;
  }

  override async close() {
    await super.close();
    this.signatures.clear();
  }
}
