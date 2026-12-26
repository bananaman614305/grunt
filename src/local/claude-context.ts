import { asRecord } from './plain-object.js';

type Obj = Record<string, unknown>;
const blocks = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function plainText(content: unknown) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length !== 1) return;
  const block = asRecord(content[0]);
  if (block?.type === 'text' && typeof block.text === 'string' && Object.keys(block).length === 2) return block.text;
}

// Work only within the history visible on this request. Map keys are exact strings,
// so no cross-session lookup, persisted fingerprints or hash collision handling.
export function claudeContext(body: Obj, project: boolean) {
  const messages = blocks(body.messages);
  const seen = new Set<string>();
  const originals = new Map<string, Map<string, string>>();
  const replacements = new Map<Obj, string>();
  const counts = { repeatedTextResults: 0, repeatedTextBytes: 0, eligibleReadResults: 0, eligibleReadBytesSaved: 0, projectedReadBytesSaved: 0 };
  const ids = new Set<string>();
  const results = new Set<string>();
  let cacheEnd = -1, toolBytes = 0, ambiguous = false;
  const resultTurns: number[] = [];
  let previousCalls = new Map<string, string>();
  const candidates: { index: number; block: Obj; replacement: string }[] = [];
  for (const [index, raw] of messages.entries()) {
    const message = asRecord(raw);
    if (message?.cache_control != null) cacheEnd = index;
    const calls = new Map<string, string>();
    for (const value of blocks(message?.content)) {
      const block = asRecord(value);
      if (!block) continue;
      if (block.cache_control != null || blocks(block.content).some(part => asRecord(part)?.cache_control != null)) cacheEnd = index;
      if (block.type === 'tool_use' && typeof block.id === 'string') {
        if (ids.has(block.id)) ambiguous = true;
        ids.add(block.id);
        if (message?.role === 'assistant' && block.name === 'Read' && typeof asRecord(block.input)?.file_path === 'string'
          && /^[a-zA-Z0-9_-]{1,128}$/.test(block.id)) calls.set(block.id, JSON.stringify(block.input));
      }
      if (block.type !== 'tool_result' || message?.role !== 'user') continue;
      if (resultTurns.at(-1) !== index) resultTurns.push(index);
      const id = block.tool_use_id;
      if (typeof id !== 'string') continue;
      if (results.has(id)) ambiguous = true;
      results.add(id);
      const text = plainText(block.content);
      if (!text) continue;
      const length = Buffer.byteLength(text);
      toolBytes += length;
      if (seen.has(text)) {
        counts.repeatedTextResults++;
        counts.repeatedTextBytes += length;
      }
      seen.add(text);
      const input = previousCalls.get(id);
      if (!input || length < 4096 || (block.is_error !== undefined && block.is_error !== false)
        || Object.keys(block).some(key => !['type', 'content', 'tool_use_id', 'is_error'].includes(key))
        || /receipt|<system-reminder>|<tool_use_error>|<persisted-output>|^\s*(?:error|failed|exception)\b/im.test(text)) continue;
      const reads = originals.get(input) ?? new Map<string, string>();
      originals.set(input, reads);
      const first = reads.get(text);
      if (first) candidates.push({ index, block, replacement: `[Identical Read result to ${first}]` });
      else reads.set(text, id);
    }
    previousCalls = calls;
  }
  // Leave the cached prefix and four most recent tool-result turns untouched.
  const recent = resultTurns.at(-4) ?? 0;
  if (!ambiguous && toolBytes >= 64 * 1024 && body.cache_control == null) {
    for (const { index, block, replacement } of candidates) {
      if (index <= cacheEnd || index >= recent) continue;
      counts.eligibleReadResults++;
      counts.eligibleReadBytesSaved += bytes(block.content) - bytes(replacement);
      if (project) replacements.set(block, replacement);
    }
  }
  if (!replacements.size) return { body, counts };
  counts.projectedReadBytesSaved = counts.eligibleReadBytesSaved;
  const projected = messages.map(raw => {
    const message = asRecord(raw);
    const content = blocks(message?.content);
    if (!content.some(block => replacements.has(block as Obj))) return raw;
    return { ...message, content: content.map(value => {
      const block = value as Obj;
      const replacement = replacements.get(block);
      return replacement ? { ...block, content: replacement } : block;
    }) };
  });
  return { body: { ...body, messages: projected }, counts };
}
