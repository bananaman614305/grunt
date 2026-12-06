import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { quotaRetryAfter } from './quota-timing.js';
import { readBoundedText } from './http-transport.js';
import { hasPromptPolicySignal, PromptPolicyRefusal } from './provider-error.js';
import { SourceError } from './source-contract.js';
import { openCodeNativeFetch } from './opencode-native-fetch.js';

const hopHeaders = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding']);

export async function oneOpenCodeCall(baseURL: string, signal: AbortSignal, completedToolTurns: () => number, native?: { binary: string; cwd: string }) {
  const upstream = new URL(baseURL);
  const prefix = '/' + randomUUID();
  let calls = 0;
  let failure: SourceError | undefined;
  const controller = new AbortController();
  const callSignal = AbortSignal.any([signal, controller.signal]);
  const listener = createServer(async (request, response) => {
    const path = request.url;
    if (request.method !== 'POST' || !path?.startsWith(prefix + '/')) {
      response.writeHead(404).end();
      return;
    }
    // Each dispatch after the first must follow a correlated client tool result.
    // CLI retries and loops cannot spend that budget on their own.
    if (failure || calls >= 1 + completedToolTurns()) {
      response.writeHead(400).end();
      return;
    }
    calls++;
    try {
      const target = new URL(upstream);
      const suffix = new URL(path, 'http://127.0.0.1');
      target.pathname = upstream.pathname.replace(/\/$/, '') + suffix.pathname.slice(prefix.length);
      target.search = suffix.search;
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value && !hopHeaders.has(name)) headers.set(name, typeof value === 'string' ? value : value.join(', '));
      }
      const result = native
        ? await openCodeNativeFetch(native, target, headers, request, callSignal)
        : await fetch(target, { method: 'POST', headers, body: Readable.toWeb(request) as unknown as ReadableStream,
          ...{ duplex: 'half' }, redirect: 'error', signal: callSignal });
      let refusalBody: string | undefined;
      if (!result.ok) {
        const retryAfter = quotaRetryAfter(result.headers.get('Retry-After'));
        const code = result.status === 429 ? 'quota' : result.status === 401 ? 'logged_out' : result.status === 403 ? 'refused' : 'upstream';
        failure = new SourceError(code, `OpenCode upstream returned HTTP ${result.status}`, retryAfter, undefined,
          { httpStatus: result.status, transport: 'http', endpointLabel: 'local.opencode' });
        if (result.status === 403) {
          refusalBody = await readBoundedText(result, callSignal, 16384).catch(() => '');
          callSignal.throwIfAborted();
          if (hasPromptPolicySignal(refusalBody)) failure = new PromptPolicyRefusal(failure.message, failure.diagnostics, retryAfter);
        }
      }
      result.headers.forEach((value, name) => { if (!hopHeaders.has(name)) response.setHeader(name, value); });
      response.writeHead(result.status);
      if (refusalBody !== undefined) response.end(refusalBody);
      else if (result.body) await pipeline(Readable.fromWeb(result.body as NodeReadableStream<Uint8Array>), response, { signal: callSignal });
      else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(listener.address() as { port: number }).port}${prefix}`,
    failure: () => failure,
    close: () => {
      controller.abort();
      listener.close();
      listener.closeAllConnections();
    }
  };
}
