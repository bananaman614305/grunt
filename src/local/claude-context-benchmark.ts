import assert from 'node:assert/strict';
import { wireCodec } from './api-codecs.js';
import { claudeContext } from './claude-context.js';
import { claudeHistory } from './fixtures/claude-history.js';
import { estimatedInputTokens } from './source-contract.js';

const codec = wireCodec('messages');
for (const workload of ['short', 'unique', 'unchanged', 'edited']) {
  const turns = workload === 'short' ? 6 : 32;
  // The edited workload changes a value while keeping the same Read input.
  const body = claudeHistory(turns, 256, turn => {
    if (workload === 'unique') return String(turn);
    return workload === 'edited' && turn >= turns / 2 ? 'updated' : 'café';
  });
  const original = codec.decodeBody(body, body);
  for (const project of [false, true]) {
    const start = performance.now();
    const { body: history, counts } = claudeContext(body, project);
    const decoded = codec.decodeBody(history, body);
    const elapsedMs = performance.now() - start;
    const bytes = Buffer.byteLength(JSON.stringify(history));
    const saved = Buffer.byteLength(JSON.stringify(body)) - bytes;
    const estimatedTokens = estimatedInputTokens(decoded);
    const estimatedTokensSaved = estimatedInputTokens(original) - estimatedTokens;
    assert.equal(saved, counts.projectedReadBytesSaved);
    const expected = workload === 'unchanged' ? 27 : workload === 'edited' ? 26 : 0;
    assert.equal(counts.eligibleReadResults, expected);
    assert.equal(saved > 0, project && expected > 0);
    assert.equal(estimatedTokensSaved > 0, saved > 0);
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
    console.log(JSON.stringify({ workload, turns, project, elapsedMs, bytes, estimatedTokens, estimatedTokensSaved, ...counts }));
  }
}
