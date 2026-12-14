import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

export async function createReceiptRecorder() {
  const receipts = [];
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/proof/receipt') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    receipts.push(JSON.parse(Buffer.concat(chunks)));
    response.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, receipts, endpoint: `http://127.0.0.1:${server.address().port}/proof/receipt` };
}

// This runs inside OpenCode's Bun process. Only allowlisted metadata leaves
// the app, and the original response stays with OpenCode.
async function recordProviderReceipt(response, endpoint, continuedFrom) {
  const logId = response.headers.get('x-opencode-log-id');
  const receipt = { status: response.status };
  if (continuedFrom) receipt.deniedNativeTool = continuedFrom;
  if (/^[a-z0-9._:-]{1,128}$/i.test(logId ?? '')) receipt.logId = logId;
  if (response.status === 429) {
    const retryAfter = response.headers.get('retry-after');
    if (/^(?:\d{1,12}|[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT)$/.test(retryAfter ?? '')) {
      receipt.retryAfter = retryAfter;
    }
  }
  if (!response.ok) {
    const reader = response.clone().body?.getReader();
    if (reader) {
      const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 1000);
      try {
        let size = 0, text = '';
        const decoder = new TextDecoder();
        while (size <= 8192) {
          const chunk = await reader.read();
          if (chunk.done) {
            const type = JSON.parse(text + decoder.decode())?.error?.type;
            if (['FreeUsageLimitError', 'FreeTierError', 'RateLimitError', 'ContentFilterError',
              'PolicyError', 'ForbiddenError', 'UnauthorizedError'].includes(type)) receipt.errorType = type;
            break;
          }
          size += chunk.value.byteLength;
          if (size <= 8192) text += decoder.decode(chunk.value, { stream: true });
        }
      } catch { /* The HTTP status and correlation ID are usable without a JSON error. */ }
      finally {
        clearTimeout(timer);
        void reader.cancel().catch(() => {});
      }
    }
  }
  await fetch(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(receipt), signal: AbortSignal.timeout(1000),
  }).catch(() => {});
}

export function instrument(plugin, endpoint) {
  if (!endpoint) return plugin;
  const marker = '\n        return response;';
  const first = plugin.indexOf(marker);
  assert.ok(first !== -1 && first === plugin.lastIndexOf(marker), 'Could not uniquely attach the OpenCode receipt recorder');
  return plugin.replace(marker, () => `\n        await (${recordProviderReceipt.toString()})(response, ${JSON.stringify(endpoint)}, continuedFrom);${marker}`);
}

export function instrumentStagedPlugin(source, endpoint) {
  const write = 'await writeFile(join(hostWorkspace, runtimePluginFile), await loadOpenCodeRuntimePlugin(),';
  assert.ok(source.includes(write), 'OpenCode runtime plugin staging was not found');
  const marker = '\n        return response;';
  const replacement = JSON.stringify(instrument(marker, endpoint));
  return source.replace(write, () => `await writeFile(join(hostWorkspace, runtimePluginFile), (await loadOpenCodeRuntimePlugin()).replace(${JSON.stringify(marker)}, () => ${replacement}),`);
}

export function receiptText(receipt) {
  return [
    `Zen HTTP status: ${receipt?.status ?? 'unavailable'}`,
    `Zen error type: ${receipt?.errorType ?? (receipt?.status < 400 ? 'none' : 'unavailable')}`,
    `x-opencode-log-id: ${receipt?.logId ?? 'absent'}`,
    ...(receipt?.deniedNativeTool ? [`Continuation after native tool denial: ${receipt.deniedNativeTool}`] : []),
    ...(receipt?.status === 429 ? [`Zen Retry-After: ${receipt.retryAfter ?? 'absent or unrecognized'}`] : []),
  ].join('\n');
}
