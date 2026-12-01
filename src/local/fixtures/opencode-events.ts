// An idle SSE subscription for tests that exercise other OpenCode behavior.
export function idleEvents() {
  return new Response(new ReadableStream<Uint8Array>(), { headers: { 'Content-Type': 'text/event-stream' } });
}

export function opencodeCatalog(models: readonly string[]) {
  return Response.json({ opencode: { id: 'opencode', models: Object.fromEntries(models.map(id => [id, { id, cost: { input: 0, output: 0 } }])) } });
}
