import type { ContentPart, ImageContentPart, Message, ModelRequest } from './source-contract.js';

const labels = new WeakMap<ImageContentPart, string>();

// Labels are only for placeholders. Providers still get the standard image part.
export function rememberImageLabel(part: ImageContentPart, ...values: unknown[]) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const label = value.trim().replace(/\s+/g, ' ');
    if (!label || /[/\\]/.test(label)) continue;
    labels.set(part, label.length > 80 ? `${label.slice(0, 79)}…` : label);
    return;
  }
}

const hasImage = (message: Message): message is Message & { content: ContentPart[] } =>
  Array.isArray(message.content) && message.content.some(part => part.type === 'image_url');

// Undefined means a text-only route cannot serve this request. Explicit
// requireImage requests, system and developer images, and imageInput requests
// without message image parts still require an image-capable route; user and
// tool images fall back to a text note on text-only routes while image-capable
// routes still receive the pixels.
export function textOnlyImageHistory(request: ModelRequest): ModelRequest | undefined {
  if (request.requireImage) return undefined;
  const { messages } = request;
  if (!messages.some(hasImage)) return request.imageInput ? undefined : request;
  const lastUser = messages.findLastIndex(message => message.role === 'user');
  const lastAssistant = messages.findLastIndex(message => message.role === 'assistant' && (message.content.length || message.tool_calls?.length));
  const textMessages = messages.slice();
  for (const [index, message] of messages.entries()) {
    if (!hasImage(message)) continue;
    if (message.role === 'system' || message.role === 'developer') return undefined;
    const fresh = index === lastUser || (message.role === 'tool' && index > lastAssistant);
    const content = message.content.map(part => {
      if (part.type === 'text') return part.text;
      const label = labels.get(part);
      if (fresh) return `[${label ? `image ${label}` : 'an image'} was not shown to you. Do not guess its contents; use the look tool if available, or say you cannot see it.]`;
      return label ? `[image omitted: ${label}]` : '[image omitted]';
    }).join('\n');
    textMessages[index] = { ...message, content };
  }
  const textRequest = { ...request, messages: textMessages };
  delete textRequest.imageInput;
  return textRequest;
}
