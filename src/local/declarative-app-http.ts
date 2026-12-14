import { providerLiveness } from './provider-liveness.js';
import { execFile } from 'node:child_process';
import { readFile, readdir, readlink, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { safeApiPath } from '../registry.js';
import type { DeclarativeAppTransport } from '../registry.js';
import { registerAppTransport, spawnSandboxed } from './app-sandbox.js';
import type { AppSandboxPaths, SandboxBackend, SandboxMountSpec } from './app-sandbox.js';
import { openLinuxHttpNetwork, sandboxHttpBootstrap } from './app-http-network.js';
import { buildOpenAiChatBody, COMPLETION_MAX_BYTES, executeOpenAiHttpCompletion, openAiHttpFailure } from './http-completion.js';
import { readBoundedJson } from './http-transport.js';
import { killProcessGroup, stripAnsi } from './process-utils.js';
import { SourceError, stripReasoningHistory, upstreamToolSelection } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';
import { compileToolSchemas, validateReturnedToolCalls } from './tool-schema.js';

type Transport = Extract<DeclarativeAppTransport, { type: 'local-http' }>;

export function loopbackHttpOrigin(value: string): string | undefined {
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})$/.exec(value);
  return match && Number(match[2]) <= 65535 && match[0] === value ? value : undefined;
}

async function allocatePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function descendants(pid: number): Promise<number[]> {
  const tasks = await readdir(`/proc/${pid}/task`).catch(() => []);
  const lists = await Promise.all(tasks.map(task => readFile(`/proc/${pid}/task/${task}/children`, 'utf8').catch(() => '')));
  const children = [...new Set(lists.flatMap(list => list.trim().split(/\s+/).map(Number).filter(Boolean)))];
  return [pid, ...(await Promise.all(children.map(descendants))).flat()];
}

async function checkListener(origin: string, pid: number): Promise<boolean> {
  const [, port] = /:([0-9]+)$/.exec(origin)!;
  if (process.platform === 'linux') {
    const ownNet = await readlink('/proc/self/ns/net');
    const children = await descendants(pid);
    const namespaces = await Promise.all(children.map(child => readlink(`/proc/${child}/ns/net`).catch(() => undefined)));
    const isolated = children[namespaces.findIndex(namespace => namespace && namespace !== ownNet)];
    if (!isolated) return false;
    const portHex = Number(port).toString(16).toUpperCase().padStart(4, '0');
    const tables = await Promise.all(['tcp', 'tcp6'].map(table => readFile(`/proc/${isolated}/net/${table}`, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    })));
    const listeners = tables.join('\n').split('\n').map(line => line.trim().split(/\s+/))
      .filter(row => row[3] === '0A');
    if (!listeners.length) return false;
    const addresses = ['0100007F', '00000000000000000000000001000000'];
    if (listeners.some(row => !addresses.includes(row[1]!.split(':')[0]!))) {
      throw new SourceError('refused', 'Declarative HTTP app must bind its API to loopback');
    }
    const expected = addresses[origin.includes('[::1]') ? 1 : 0];
    const inodes = new Set(listeners.filter(row => row[1] === `${expected}:${portHex}`).map(row => `socket:[${row[9]}]`));
    for (const child of children) {
      const directory = `/proc/${child}/fd`;
      const fds = await readdir(directory).catch(() => []);
      const links = await Promise.all(fds.map(fd => readlink(`${directory}/${fd}`).catch(() => '')));
      if (links.some(link => inodes.has(link))) return true;
    }
    return false;
  }
  const exec = promisify(execFile);
  // lsof reports the owning process and the actual local address, including
  // wildcard listeners which would also accept a loopback connection.
  const result = await exec('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpn'], { timeout: 1000 }).catch(error => {
    if (error.code === 1) return { stdout: '' };
    throw error;
  });
  const ending = `:${port}`;
  const addresses = new Set([`n127.0.0.1${ending}`, `n[::1]${ending}`]);
  const lines = result.stdout.trim().split('\n');
  if (lines.some(line => line.startsWith('n') && !addresses.has(line))) throw new SourceError('refused', 'Declarative HTTP app must bind its API to loopback');
  const wanted = `n${origin.slice('http://'.length)}`;
  const pids = result.stdout.split(/\np/).filter(group => group.split('\n').includes(wanted))
    .map(group => Number(group.replace(/^p/, '').split('\n')[0]));
  if (!pids.length) return false;
  const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,pgid='], { timeout: 1000 });
  return stdout.split('\n').some(line => {
    const [owner, group] = line.trim().split(/\s+/).map(Number);
    return group === pid && owner !== undefined && pids.includes(owner);
  });
}

// Use a direct socket to the literal address. This never follows redirects or
// inherits a proxy setting and never adds host-side API credentials.
function localRequest(origin: string, path: string, signal: AbortSignal, socket?: Socket, body?: string): Promise<Response> {
  if (!loopbackHttpOrigin(origin) || !safeApiPath(path)) throw new SourceError('refused', 'Invalid declarative HTTP endpoint');
  return new Promise((resolve, reject) => {
    const req = httpRequest(origin + path, {
      signal, ...(socket ? { createConnection: () => socket } : { agent: false }),
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } })
    }, incoming => {
      try {
        const status = incoming.statusCode;
        if (status === undefined || status < 200 || status > 599) {
          throw new SourceError('upstream', 'Declarative HTTP app returned an invalid status');
        }
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(name, item);
          else if (value !== undefined) headers.set(name, value);
        }
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) incoming.resume();
        resolve(new Response(empty ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    req.on('upgrade', (_response, upgraded) => {
      upgraded.destroy();
      reject(new SourceError('upstream', 'Declarative HTTP app returned an unexpected protocol upgrade'));
    });
    req.on('error', reject);
    if (socket) req.on('socket', () => socket.resume());
    req.end(body);
  });
}

export class LocalHttpApp {
  private server?: {
    key: string; pid: number; origin: string | undefined; stop(): Promise<void>; log(): string; stopped: AbortSignal;
    request(origin: string, path: string, signal: AbortSignal, body?: string): Promise<Response>;
  };
  private idle?: NodeJS.Timeout;

  async close() {
    clearTimeout(this.idle);
    await this.server?.stop();
  }

  async complete(options: {
    id: string; key: string; program: string; transport: Transport; paths: AppSandboxPaths; spec: SandboxMountSpec;
    backend: SandboxBackend; sandboxNode: string; request: ModelRequest; model: string; signal: AbortSignal; hasProjectInstructions: boolean;
    dispatch(): void; retainWorkspace(): void; classify(text: string): SourceError;
  }) {
    const { id, transport, request, signal } = options;
    const validators = compileToolSchemas(request.tools, `${id} rejected a function tool schema`);
    clearTimeout(this.idle);
    try {
      // The app can load and cache project instructions at startup.
      if (options.hasProjectInstructions || this.server?.key !== options.key || this.server.stopped.aborted) await this.close();
      const server = this.server ?? await this.start(options);
      const active = AbortSignal.any([signal, server.stopped]);
      active.throwIfAborted();
      const origin = server.origin!;
      if (!await checkListener(origin, server.pid)) throw options.classify(server.log());
      active.throwIfAborted();
      const { tools, toolChoice } = upstreamToolSelection(request);
      const body = buildOpenAiChatBody({
        model: options.model,
        messages: stripReasoningHistory(request.messages),
        tools,
        toolChoice,
        stream: request.stream,
        includeStreamUsage: false,
        maxTokens: request.maxTokens
      });
      const liveness = providerLiveness();
      const result = await executeOpenAiHttpCompletion({
        source: id,
        url: `${origin}${transport.apiPath}`,
        fetcher: async (_url, init) => {
          if (request.stream) liveness?.awaitAcceptance();
          const response = await server.request(origin, transport.apiPath, init?.signal ?? active, typeof init?.body === 'string' ? init.body : undefined);
          if (response.status === 200) liveness?.accept();
          return response;
        },
        credentialVersion: false,
        headers: { 'Content-Type': 'application/json' },
        body,
        stream: request.stream,
        closedMessage: `${id} source closed`,
        errors: 'route',
        retire: server.stopped,
        beforeDispatch: () => options.dispatch(),
        failure: async response => {
          const payload = await readBoundedJson(response, active, COMPLETION_MAX_BYTES).catch(() => {
            active.throwIfAborted();
            return {};
          });
          const classified = options.classify(JSON.stringify(payload) + '\n' + server.log());
          if (classified.code !== 'upstream') return classified;
          return openAiHttpFailure(response, id, { body: payload, paymentAsRefusal: true });
        },
        decode: {
          servedModel: options.model,
          body: payload => {
            if (payload.error) throw options.classify(JSON.stringify(payload.error));
          },
          singleChoice: true,
          rejectEmptyToolFinish: true,
          classifyQuotaNotice: false,
          requireMessage: true,
          requireText: true,
          jsonLimit: COMPLETION_MAX_BYTES,
          toolCalls: 'strict',
          clientStream: request.stream,
          finish: reply => {
            validateReturnedToolCalls(reply.calls, validators, {
              historyMessages: [request.messages],
              onInvalidCalls() { throw new SourceError('upstream', `${id} returned an invalid native tool call`); }
            });
            return reply;
          }
        }
      }, signal, new AbortController().signal);
      if (options.hasProjectInstructions) await server.stop();
      else {
        this.idle = setTimeout(() => { void server.stop(); }, transport.idleTimeoutMs ?? 60000);
        this.idle.unref();
      }
      return result;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  private async start({ id, key, program, transport, paths, spec, backend, sandboxNode, signal, classify, retainWorkspace }: Parameters<LocalHttpApp['complete']>[0]) {
    const startSignal = AbortSignal.any([signal, AbortSignal.timeout(transport.startupTimeoutMs ?? 15000)]);
    const urlPattern = transport.urlPattern && new RegExp(transport.urlPattern);
    const portPattern = transport.portPattern && new RegExp(transport.portPattern);
    const usesPort = transport.args.some(arg => arg.includes('{{port}}'));
    const port = usesPort ? await allocatePort() : undefined;
    startSignal.throwIfAborted();
    const workDir = spec.workDir;
    const network = backend.kind === 'bwrap' ? await openLinuxHttpNetwork() : undefined;
    const args = transport.args.map(arg => arg.replaceAll('{{port}}', String(port ?? '')));
    let child;
    try {
      child = await spawnSandboxed(network ? sandboxNode : program,
        network ? ['--eval', sandboxHttpBootstrap, '--', program, ...args] : args,
        { ...spec, localHttp: network ? { bridgeDir: network.directory } : {} },
        { backend, stdio: [network ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (error) {
      await network?.close();
      throw error;
    }
    child.stdin?.on('error', () => {});
    retainWorkspace();
    const stopped = new AbortController();
    let output = '', stdout = '';
    let spawnError: NodeJS.ErrnoException | undefined;
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    let unregister: (() => void) | undefined;
    let closing: Promise<void> | undefined;
    const server = {
      key, pid: child.pid ?? 0, origin: undefined as string | undefined, stopped: stopped.signal, log: () => output,
      async request(origin: string, path: string, active: AbortSignal, body?: string) {
        const socket = await network?.socket(child, origin, active);
        try { return await localRequest(origin, path, active, socket, body); }
        catch (error) { socket?.destroy(); throw error; }
      },
      stop: () => closing ??= (async () => {
        stopped.abort(spawnError?.code === 'ENOENT'
          ? new SourceError('not_installed', `${id} sandboxed app is not installed`)
          : classify(output || (spawnError?.message ?? '')));
        unregister?.();
        killProcessGroup(child.pid);
        await closed;
        await network?.close();
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
        if (this.server === server) delete this.server;
      })()
    };
    this.server = server;
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error;
      void server.stop();
    });
    child.once('exit', () => { void server.stop(); });
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = (stdout + chunk).slice(-16384);
      output = (output + chunk).slice(-16384);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { output = (output + chunk).slice(-16384); });
    try {
      unregister = registerAppTransport(paths, server.stop);
      const active = AbortSignal.any([startSignal, stopped.signal]);
      let pollMs = 50;
      while (true) {
        active.throwIfAborted();
        const clean = stripAnsi(stdout.slice(0, stdout.lastIndexOf('\n') + 1));
        const url = urlPattern && clean.match(urlPattern);
        const announced = portPattern && clean.match(portPattern);
        const candidate = url ? url[1] ?? url[0]
          : announced ? `http://127.0.0.1:${announced[1] ?? announced[0]}`
            : !urlPattern && !portPattern && port ? `http://127.0.0.1:${port}` : undefined;
        if (candidate !== undefined) {
          const origin = loopbackHttpOrigin(candidate);
          if (!origin || port !== undefined && Number(origin.slice(origin.lastIndexOf(':') + 1)) !== port) {
            throw new SourceError('refused', 'Declarative HTTP app announced an invalid loopback endpoint');
          }
          if (await checkListener(origin, server.pid)) {
            if (!transport.healthPath || await this.healthy(server.request, origin, transport.healthPath, active)) {
              active.throwIfAborted();
              server.origin = origin;
              return server;
            }
          }
        }
        await delay(pollMs, undefined, { signal: active });
        pollMs = Math.min(250, pollMs + 50);
      }
    } catch (error) {
      const stopReason = stopped.signal.aborted ? stopped.signal.reason : undefined;
      await server.stop();
      if (!signal.aborted && startSignal.aborted) {
        const classified = classify(output);
        if (classified.code !== 'upstream') throw classified;
        throw new SourceError('timeout', 'Declarative HTTP app did not become ready');
      }
      if (!signal.aborted && stopReason !== undefined) throw stopReason;
      throw error;
    }
  }

  private async healthy(request: NonNullable<LocalHttpApp['server']>['request'], origin: string, path: string, signal: AbortSignal): Promise<boolean> {
    try {
      const response = await request(origin, path, AbortSignal.any([signal, AbortSignal.timeout(500)]));
      await response.body?.cancel();
      return response.ok;
    } catch { return false; }
  }
}
