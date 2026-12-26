import assert from 'node:assert/strict';
import { wireCodec } from './api-codecs.js';
import { claudeContext } from './claude-context.js';
import { claudeHistory } from './fixtures/claude-history.js';

const codec = wireCodec('messages');
for (const turns of [6, 32]) {
  const body = claudeHistory(turns);
  const original = codec.decodeBody(body, body);
  for (const project of [false, true]) {
    const start = performance.now();
    const { body: history, counts } = claudeContext(body, project);
    const decoded = codec.decodeBody(history, body);
    const elapsedMs = performance.now() - start;
    const saved = Buffer.byteLength(JSON.stringify(body)) - Buffer.byteLength(JSON.stringify(history));
    assert.equal(saved, counts.projectedReadBytesSaved);
    assert.equal(saved > 0, project && turns === 32);
    const visible = new Map<string, unknown>();
    for (const message of decoded.messages) {
      if (message.role !== 'tool' || typeof message.content !== 'string') continue;
      const reference = /^\[Identical Read result to (read_\d+)\]$/.exec(message.content)?.[1];
      if (reference) {
        const content = visible.get(reference);
        assert.equal(typeof content, 'string');
        message.content = content as string;
      } else visible.set(message.tool_call_id!, message.content);
    }
    assert.deepEqual(decoded, original);
    console.log(JSON.stringify({ turns, project, elapsedMs, ...counts }));
  }
}
