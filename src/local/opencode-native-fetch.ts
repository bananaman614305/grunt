import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// Run in the Bun runtime built into the official OpenCode executable. The
// first stdin line carries request metadata and the rest carries its body.
const forward = `
  import { Readable } from 'node:stream';
  import { pipeline } from 'node:stream/promises';

  const input = Buffer.from(await Bun.stdin.arrayBuffer());
  const split = input.indexOf(10);
  const { url, headers } = JSON.parse(input.subarray(0, split));
  const originalBody = input.subarray(split + 1);
  let body = originalBody;
  if (new URL(url).pathname.endsWith('/chat/completions')) {
    const completion = JSON.parse(originalBody);
    if (completion.tools?.length) {
      completion.tool_choice = 'none';
      body = JSON.stringify(completion);
    }
  }
  const response = await fetch(url, {
    method: 'POST', headers, body, redirect: 'error',
  });
  process.stdout.write(JSON.stringify([response.status, [...response.headers]]) + '\\n');
  if (response.body) await pipeline(Readable.fromWeb(response.body), process.stdout);
`;

export async function openCodeNativeFetch({ binary, cwd }: { binary: string; cwd: string }, url: URL, headers: Headers, request: Readable, signal: AbortSignal) {
  signal.throwIfAborted();
  const env = { ...process.env, BUN_BE_BUN: '1', BUN_OPTIONS: '' };
  const child = spawn(binary, ['--config=bunfig.toml', '--no-env-file', '-e', forward], { cwd, env, signal, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise<number | null>(resolve => {
    child.on('error', () => resolve(null));
    child.once('close', resolve);
  });
  async function* send() {
    const values: [string, string][] = [];
    headers.forEach((value, name) => values.push([name, value]));
    yield JSON.stringify({ url, headers: values }) + '\n';
    yield* request;
  }
  const sent = pipeline(send(), child.stdin, { signal });
  void sent.catch(() => {});

  const chunks = child.stdout[Symbol.asyncIterator]();
  try {
    let metadata = Buffer.alloc(0);
    for (let next = await chunks.next(); !next.done; next = await chunks.next()) {
      const chunk: Buffer = next.value;
      const newline = chunk.indexOf(10);
      if (newline < 0) {
        metadata = Buffer.concat([metadata, chunk]);
        if (metadata.length > 64 * 1024) throw new Error('OpenCode transport response headers are too large');
        continue;
      }
      const [status, responseHeaders] = JSON.parse(Buffer.concat([metadata, chunk.subarray(0, newline)]).toString());
      async function* receive() {
        try {
          yield chunk.subarray(newline + 1);
          for await (const data of { [Symbol.asyncIterator]: () => chunks }) yield data;
          await sent;
          if (await exited !== 0) throw new Error('OpenCode transport stopped during the response');
        } finally {
          if (child.exitCode === null) child.kill();
        }
      }
      if (status === 204 || status === 205 || status === 304) {
        await sent;
        if (await exited !== 0) throw new Error('OpenCode transport stopped during the response');
        return new Response(null, { status, headers: responseHeaders });
      }
      return new Response(Readable.toWeb(Readable.from(receive())) as ReadableStream, { status, headers: responseHeaders });
    }
    throw new Error('OpenCode transport returned no response');
  } catch (error) {
    child.kill();
    throw error;
  }
}
