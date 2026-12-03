import type { ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request } from 'node:http';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPublicResolvedAddress } from './declarative-api.js';
import { abortable } from './http-transport.js';

// Runs with the app in a private bubblewrap network namespace. The host gives
// it a connection ID over stdin. It opens a stream back over a read-only mount
// so the app cannot substitute a symlink for a host-side socket pathname.
export const sandboxHttpBootstrap = String.raw`
const { spawn } = require('node:child_process');
const { connect, createServer } = require('node:net');
const { createInterface } = require('node:readline');
const [program, ...args] = process.argv.slice(1);
function pipe(left, right) {
  left.on('error', () => right.destroy());
  right.on('error', () => left.destroy());
  left.on('close', () => right.destroy());
  right.on('close', () => left.destroy());
  left.pipe(right).pipe(left);
}
const proxy = createServer(socket => pipe(socket, connect('/sandbox/http-bridge/egress')));
proxy.listen(0, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + proxy.address().port;
  const noProxy = 'localhost,127.0.0.1,::1,[::1]';
  const env = { ...process.env, HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
    NO_PROXY: noProxy, no_proxy: noProxy, NODE_USE_ENV_PROXY: '1' };
  const child = spawn(program, args, { env, stdio: ['ignore', 'inherit', 'inherit'], shell: false });
  child.on('error', error => { console.error(error.message); process.exit(1); });
  child.on('exit', code => process.exit(code ?? 1));
});
const control = createInterface({ input: process.stdin });
control.on('line', line => {
  const [id, host, port] = line.split(' ');
  if (!/^[a-f0-9-]{36}$/.test(id) || !['127.0.0.1', '::1'].includes(host) || !/^[0-9]{1,5}$/.test(port)) return;
  const incoming = connect('/sandbox/http-bridge/inference');
  incoming.write(id + '\n');
  pipe(incoming, connect(Number(port), host));
});
control.on('close', () => process.exit(0));
`;

async function publicAddress(host: string): Promise<string> {
  const answers = await lookup(host, { all: true });
  if (!answers.length || answers.some(({ address }) => !isPublicResolvedAddress(address))) {
    throw new Error('Sandbox HTTP proxy requires a public address');
  }
  return answers[0]!.address;
}

// Apps inside the namespace use conventional HTTP(S) proxy variables for
// outbound traffic. Pin public DNS answers before connecting from the host.
function createEgress() {
  const proxy = createHttpServer({ requestTimeout: 30000 }, (incoming, outgoing) => {
    void (async () => {
      const target = new URL(incoming.url ?? '');
      if (target.protocol !== 'http:' || target.username || target.password || target.port && target.port !== '80') {
        outgoing.writeHead(403).end();
        return;
      }
      const address = await publicAddress(target.hostname.replace(/^\[|\]$/g, ''));
      if (outgoing.destroyed) return;
      const headers = { ...incoming.headers, host: target.host, connection: 'close' };
      delete headers['proxy-authorization'];
      const upstream = request({ hostname: address, port: 80, path: target.pathname + target.search,
        method: incoming.method, headers, agent: false, timeout: 30000 }, response => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.on('error', () => outgoing.destroy());
        response.pipe(outgoing);
      });
      outgoing.on('close', () => upstream.destroy());
      upstream.on('timeout', () => upstream.destroy());
      upstream.on('error', () => outgoing.destroy());
      incoming.pipe(upstream);
    })().catch(() => { if (!outgoing.destroyed) outgoing.writeHead(403).end(); });
  });
  proxy.on('connect', (incoming, client, head) => {
    client.on('error', () => client.destroy());
    void (async () => {
      const target = /^([A-Za-z0-9.-]+|\[[0-9a-f:]+\]):443$/i.exec(incoming.url ?? '');
      if (!target) throw new Error('Expected an HTTPS destination');
      const address = await publicAddress(target[1]!.replace(/^\[|\]$/g, ''));
      if (client.destroyed) return;
      const upstream = connect(443, address);
      upstream.setTimeout(120000, () => upstream.destroy());
      client.on('close', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => client.destroy());
      upstream.once('connect', () => {
        if (client.destroyed) return;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
    })().catch(() => { if (!client.destroyed) client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); });
  });
  return proxy;
}

export async function openLinuxHttpNetwork() {
  const directory = await mkdtemp(join(tmpdir(), 'grunt-http-'));
  const pending = new Map<string, (socket: Socket) => void>();
  const egress = createEgress();
  const inference = createServer(socket => {
    let greeting = Buffer.alloc(0);
    function read(chunk: Buffer) {
      greeting = Buffer.concat([greeting, chunk]);
      const newline = greeting.indexOf(10);
      if (newline === -1 && greeting.length <= 36) return;
      socket.off('data', read);
      const id = newline === 36 ? greeting.toString('ascii', 0, newline) : '';
      const receive = pending.get(id);
      if (!receive) { socket.destroy(); return; }
      pending.delete(id);
      socket.pause();
      socket.unshift(greeting.subarray(newline + 1));
      receive(socket);
    }
    socket.on('data', read);
  });
  const sockets = new Set<Socket>();
  const close = async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([inference, egress].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(directory, { recursive: true, force: true });
  };
  try {
    for (const [server, name] of [[inference, 'inference'], [egress, 'egress']] as const) {
      server.maxConnections = 64;
      server.on('connection', socket => {
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => sockets.delete(socket));
      });
      const listening = once(server, 'listening');
      server.listen(join(directory, name));
      await listening;
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    directory, close,
    async socket(child: ChildProcess, origin: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const id = randomUUID();
      const target = new URL(origin);
      const host = target.hostname === '[::1]' ? '::1' : target.hostname;
      const port = target.port || '80';
      const connected = new Promise<Socket>(resolve => pending.set(id, resolve));
      try {
        child.stdin?.write(`${id} ${host} ${port}\n`);
        return await abortable(connected, signal);
      } finally {
        pending.delete(id);
      }
    }
  };
}
