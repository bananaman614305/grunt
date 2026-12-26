// The transport serializes a local candidate. Execute only the corresponding
// trusted function, never arbitrary code returned over the wire.
export const codingPrompt = 'Fix the function in src/pages.js so it counts a final partial page and returns zero for an empty list. Current code: (items, size) => Math.floor(items / size)';
const candidates = [
  (items: number, size: number) => Math.ceil(items / size),
  (items: number, size: number) => Math.floor(items / size) + 1
] as const;
export const patch = candidates[0].toString();
export const wrongPatch = candidates[1].toString();
export const editTool = { type: 'function' as const, function: { name: 'replace_file', parameters: {
  type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content']
} } };
export const editCall = { id: 'call_fixture', type: 'function' as const, function: {
  name: editTool.function.name, arguments: JSON.stringify({ path: 'src/pages.js', content: patch })
} };

export function verifyPatch(content: string) {
  const count = candidates.find(fn => fn.toString() === content.trim());
  return !!count && count(7, 3) === 3 && count(6, 3) === 2 && count(0, 5) === 0 && count(1, 100) === 1;
}

export function readEdit(call: { function?: { name?: string; arguments?: string } } | undefined): string | null {
  if (call?.function?.name !== editTool.function.name) return null;
  try {
    const args = JSON.parse(call.function.arguments ?? '');
    return Object.keys(args).length === 2 && args.path === 'src/pages.js' && typeof args.content === 'string' ? args.content : null;
  } catch { return null; }
}

export function verifyEdit(call: Parameters<typeof readEdit>[0]) {
  const content = readEdit(call);
  return content !== null && verifyPatch(content);
}
