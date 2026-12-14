import { serve } from '@hono/node-server';
import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OpenClientSessionOptions, SquireClientSession } from '@trusty-squire/mcp/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DECLARATIVE_OPENAI_INSTALL,
  adapterErrors,
  bundledModels,
  bundledRegistry,
  catalogPolicyErrors,
  isDeclarativeAdapter,
  isSupportedAdapter,
  isSupportedRuntimeAdapter,
  knownAdapters,
  migratedAdapters,
  validateLegacyRegistry,
  validateRegistry
} from '../registry.js';
import type { DeclarativeAdapter, Registry } from '../registry.js';
import { effectiveModelScore } from '../model-gate.js';
import { createLocalApp } from './api.js';
import {
  DATA_SHARING_POLICIES,
  approveDataSharing,
  declarativeDataSharingPolicy,
  readDataSharingConsent,
  registryDataSharingPolicies
} from './data-sharing.js';
import { hasDeadKey } from './dead-key.js';
import {
  DECLARATIVE_STORE_LABEL,
  DeclarativeApi,
  declarativeSquireStore,
  declarativeTransport,
  setupDeclarativeApi
} from './declarative-api.js';
import { setupFallbacks } from './fallback-setup.js';
import { configure, wrapVerifiedCompletionFetch } from './main.js';
import { readDeclarativeProviderGrant } from './provider-grant.js';
import { BrowserSquire, PROVIDERS, setup } from './setup.js';
import { SignupModels } from './signup-models.js';
import { SourceError, Sources, canReplay } from './source.js';
import type { Tool, ToolCall } from './source.js';
import { PROVIDER_DIRECT_ORIGINS, isVaultProvider, vaultPath } from './vault.js';
import { checkFallbackServices, checkService, smokeTest, wizard } from './wizard.js';

const ACME_ID = 'acme-free';
const ACME_HOST = 'api.acme.example';
const ACME_ORIGIN = `https://${ACME_HOST}`;
const ACME_SIGNUP = 'https://acme.example/signup';
const ACME_MODEL = 'deepseek-v4.1-flash:free';
const ACME_PUBLIC_IP = '93.184.216.34';
const ACME_SYNTHETIC_KEY = 'sk-acme-synthetic-zero-code-key-1234';

const dayOffset = (days: number) => new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function acmeAdapter(overrides: Partial<DeclarativeAdapter> = {}): DeclarativeAdapter {
  const { declarative: declarativeOverrides, ...rest } = overrides;
  return {
    id: ACME_ID,
    kind: 'model',
    modalities: ['text'],
    install: DECLARATIVE_OPENAI_INSTALL,
    signup: ACME_SIGNUP,
    hints: "On /signup click 'Continue with Google'. On /keys click 'Copy API key'.",
    expires: dayOffset(30),
    ...rest,
    declarative: {
      baseUrl: ACME_ORIGIN,
      apiPath: '/v1/chat/completions',
      modelsEndpoint: '/v1/models',
      zeroPriceCheck: 'models_catalog',
      stream: false,
      disclosure: 'Prompts and tool context pass through Acme Free API and its upstream inference host.',
      policyVersion: '2026-12-01',
      policyUrl: 'https://acme.example/privacy',
      name: 'Acme Free',
      minContextLength: 128000,
      verifyToolSchema: true,
      ...declarativeOverrides
    }
  };
}

function acmeRegistry(adapter: DeclarativeAdapter = acmeAdapter(), overrides: Partial<Registry> = {}): Registry {
  return {
    version: 1,
    published: new Date(Date.parse(bundledRegistry.published) + 60_000).toISOString(),
    adapters: [adapter],
    ...overrides
  };
}

const weatherTool: Tool = {
  type: 'function',
  function: {
    name: 'lookup_weather',
    description: 'Look up current weather for a city',
    parameters: {
      type: 'object',
      properties: {
        city: { type: 'string' },
        unit: { type: 'string', enum: ['c', 'f'] }
      },
      required: ['city'],
      additionalProperties: false
    }
  }
};

type UpstreamHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>;

let directory: string;
const cleanups: (() => Promise<void>)[] = [];

async function startLocalUpstream(handler: UpstreamHandler) {
  const seenRequests: { method: string; url: string; auth: string | null; body: string }[] = [];
  const transportChecks: { lookupHost: string; hostname: string; servername: string; port: number; hostHeader: string }[] = [];

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      seenRequests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        auth: req.headers.authorization ?? null,
        body
      });
      void Promise.resolve(handler(req, res, body)).catch(error => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(error));
      });
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const port = address.port;
  cleanups.push(() => new Promise<void>(resolve => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  }));

  let lastLookupHost = '';
  const lookupSpy = vi.spyOn(declarativeTransport, 'lookup').mockImplementation((async (host: string) => {
    lastLookupHost = host;
    if (host !== ACME_HOST) throw new Error(`Unexpected DNS lookup outside local test host: ${host}`);
    return [{ address: ACME_PUBLIC_IP, family: 4 }];
  }) as never);

  const requestSpy = vi.spyOn(declarativeTransport, 'request').mockImplementation(((
    options: Record<string, unknown>,
    cb: (res: IncomingMessage) => void
  ) => {
    const headers = (options.headers ?? {}) as Record<string, string>;
    expect(options.hostname).toBe(ACME_PUBLIC_IP);
    expect(options.servername).toBe(ACME_HOST);
    expect(options.port).toBe(443);
    expect(headers.host).toBe(ACME_HOST);
    transportChecks.push({
      lookupHost: lastLookupHost,
      hostname: String(options.hostname),
      servername: String(options.servername),
      port: Number(options.port),
      hostHeader: String(headers.host)
    });
    return httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: String(options.path),
        method: String(options.method ?? 'GET'),
        headers,
        ...(options.signal ? { signal: options.signal as AbortSignal } : {})
      },
      cb
    );
  }) as never);

  return { port, seenRequests, transportChecks, lookupSpy, requestSpy };
}

function createSimulatedBrowserSquire(options: {
  directory: string;
  registry: () => Registry;
  apiKey?: string;
  signal?: AbortSignal;
  onProviderOpen?: (input: OpenClientSessionOptions) => Promise<void> | void;
  hangDuringObserve?: boolean;
}) {
  const providerSessions: OpenClientSessionOptions[] = [];
  const apiKey = options.apiKey ?? ACME_SYNTHETIC_KEY;

  const chooseSpy = vi.spyOn(SignupModels.prototype, 'choose').mockImplementation(async (_request, signal) => {
    signal.throwIfAborted();
    const call: ToolCall = {
      id: 'step_capture',
      type: 'function',
      function: {
        name: 'browser_step',
        arguments: JSON.stringify({ action: 'capture', control: 1 })
      }
    };
    return { call, source: 'test-planner', model: 'test-planner' };
  });

  const openSession = vi.fn(async (input: OpenClientSessionOptions) => {
    input.signal?.throwIfAborted();
    if (input.url === 'https://accounts.google.com/AccountChooser') {
      return {
        currentPage: async () => ({
          ok: true,
          result: { contextId: 'ctx-g', pageId: 'page-g', docGen: 1, origin: 'https://accounts.google.com', url: 'https://accounts.google.com/signin' }
        }),
        pages: async () => ({ ok: true, result: [] }),
        observe: async () => ({ ok: true, result: { elements: [] } }),
        close: async () => {}
      } as unknown as SquireClientSession;
    }

    providerSessions.push(input);
    await options.onProviderOpen?.(input);

    const parsed = new URL(input.url);
    return {
      currentPage: async ({ signal }: { signal?: AbortSignal } = {}) => {
        signal?.throwIfAborted();
        return {
          ok: true,
          result: { contextId: 'ctx-acme', pageId: 'page-acme', docGen: 1, origin: parsed.origin, url: `${parsed.origin}/keys` }
        };
      },
      pages: async () => ({ ok: true, result: [] }),
      observe: async (_params: unknown, { signal }: { signal?: AbortSignal } = {}) => {
        if (options.hangDuringObserve) {
          await new Promise<never>((_resolve, reject) => {
            const abort = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
            if (signal?.aborted) abort();
            else signal?.addEventListener('abort', abort, { once: true });
          });
        }
        return {
          ok: true,
          result: {
            elements: [
              { ref: 'ref-copy-key', tag: 'button', role: 'button', ariaLabel: 'Copy API key', visible: true }
            ]
          }
        };
      },
      vaultCaptureFromPage: async (params: { expectedOrigin: string; name: string; fieldName: string; operationId: string; kind: 'api_key' }) => {
        const dest = input.captureDestination;
        if (!dest || dest.kind !== 'caller_sink') {
          throw new Error('Expected BrowserSquire caller_sink capture destination');
        }
        const stored = await dest.sink.store({
          origin: params.expectedOrigin,
          kind: params.kind,
          name: params.name,
          fields: { [params.fieldName]: apiKey },
          operationId: params.operationId
        });
        return { ok: true, result: { captured: true, stored: stored.stored, entryId: stored.entryId } };
      },
      close: async () => {}
    } as unknown as SquireClientSession;
  });

  const squire = new BrowserSquire({
    directory: options.directory,
    registry: options.registry,
    ...(options.signal ? { signal: options.signal } : {}),
    signupRuntime: {
      connect: async () => ({ state: 'existing', openSession })
    }
  });
  cleanups.push(async () => {
    chooseSpy.mockRestore();
    await squire.close();
  });

  return { squire, openSession, providerSessions };
}

async function startLocalDaemon(registryFeed: () => Registry, envDir: string) {
  let port = 0;
  const sources = configure({ GRUNT_CONFIG_DIR: envDir }, registryFeed);
  const app = createLocalApp(sources, { get port() { return port; } });
  const server = serve({ fetch: wrapVerifiedCompletionFetch(app.fetch, () => sources.verifying), hostname: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => {
    if (server.listening) resolve();
    else server.once('listening', () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    await new Promise<void>(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await sources.close();
  });
  return { port, sources, app };
}

function standardCatalogPayload() {
  return {
    data: [{
      id: ACME_MODEL,
      is_free: true,
      pricing: { prompt: '0', completion: '0' },
      context_length: 131072,
      capabilities: { tool_calling: true }
    }]
  };
}

function writeSse(res: ServerResponse, frames: unknown[], includeDone = true) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of frames) {
    res.write(`data: ${JSON.stringify(frame)}\n\n`);
  }
  if (includeDone) res.write('data: [DONE]\n\n');
  res.end();
}

function parseSseData(raw: string): Record<string, unknown>[] {
  return raw
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim())
    .filter(line => line && line !== '[DONE]')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

function handleWeatherAndSmokeCompletion(
  req: IncomingMessage,
  res: ServerResponse,
  body: string
) {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/v1/models') {
    res.end(JSON.stringify(standardCatalogPayload()));
    return;
  }
  if (req.url === '/v1/chat/completions') {
    const parsed = JSON.parse(body) as {
      model: string;
      messages: { role: string; content: string; tool_call_id?: string }[];
      tools?: Tool[];
    };
    expect(parsed.model).toBe(ACME_MODEL);
    if (parsed.tools?.some(tool => tool.type === 'function' && (tool.function as { name?: string }).name === 'setup_ready')) {
      res.end(JSON.stringify({
        model: ACME_MODEL,
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: null,
            tool_calls: [{ id: 'call_smoke_1', type: 'function', function: { name: 'setup_ready', arguments: '{}' } }]
          }
        }],
        usage: { prompt_tokens: 18, completion_tokens: 6, total_cost: 0 }
      }));
      return;
    }
    const toolResult = parsed.messages.find(message => message.role === 'tool');
    if (toolResult) {
      expect(toolResult.tool_call_id).toBe('call_weather_wizard');
      expect(toolResult.content).toBe('{"temp":18,"condition":"sunny"}');
      res.end(JSON.stringify({
        model: ACME_MODEL,
        choices: [{ finish_reason: 'stop', message: { content: 'It is 18C and sunny in Boston.' } }],
        usage: { prompt_tokens: 42, completion_tokens: 10, total_cost: 0 }
      }));
      return;
    }
    if (parsed.tools?.some(tool => tool.type === 'function' && (tool.function as { name?: string }).name === 'lookup_weather')) {
      res.end(JSON.stringify({
        model: ACME_MODEL,
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            content: null,
            tool_calls: [{ id: 'call_weather_wizard', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Boston","unit":"c"}' } }]
          }
        }],
        usage: { prompt_tokens: 24, completion_tokens: 11, total_cost: 0 }
      }));
      return;
    }
    res.end(JSON.stringify({
      model: ACME_MODEL,
      choices: [{ finish_reason: 'stop', message: { content: `grunt is ready (${ACME_ID}).` } }],
      usage: { prompt_tokens: 14, completion_tokens: 8, total_cost: 0 }
    }));
    return;
  }
  res.statusCode = 404;
  res.end();
}

async function runLiveDaemonToolRoundTrip(port: number, cwd: string, model = 'grunt') {
  const turn1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      cwd,
      stream: false,
      messages: [{ role: 'user', content: 'What is the weather in Boston?' }],
      tools: [weatherTool]
    }),
    signal: AbortSignal.timeout(5000)
  });
  expect(turn1.status).toBe(200);
  expect(turn1.headers.get('x-grunt-source')).toBe(ACME_ID);
  expect(turn1.headers.get('x-grunt-model')).toBe(ACME_MODEL);
  const body1 = await turn1.json() as { choices: { finish_reason: string; message: { tool_calls: ToolCall[] } }[] };
  expect(body1.choices[0]!.finish_reason).toBe('tool_calls');
  expect(body1.choices[0]!.message.tool_calls).toEqual([{
    id: 'call_weather_wizard',
    type: 'function',
    function: { name: 'lookup_weather', arguments: '{"city":"Boston","unit":"c"}' }
  }]);

  const turn2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      cwd,
      stream: false,
      messages: [
        { role: 'user', content: 'What is the weather in Boston?' },
        { role: 'assistant', content: null, tool_calls: body1.choices[0]!.message.tool_calls },
        { role: 'tool', tool_call_id: 'call_weather_wizard', content: '{"temp":18,"condition":"sunny"}' }
      ],
      tools: [weatherTool]
    }),
    signal: AbortSignal.timeout(5000)
  });
  expect(turn2.status).toBe(200);
  expect(turn2.headers.get('x-grunt-source')).toBe(ACME_ID);
  const body2 = await turn2.json() as { choices: { finish_reason: string; message: { content: string } }[] };
  expect(body2.choices[0]!.finish_reason).toBe('stop');
  expect(body2.choices[0]!.message.content).toBe('It is 18C and sunny in Boston.');
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'grunt-std-provider-e2e-'));
  vi.stubEnv('GRUNT_CONFIG_DIR', directory);
  vi.stubEnv('GRUNT_SETUP_NO_DATA_SHARING', '');
});

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!().catch(() => {});
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

describe('zero-code standard OpenAI-compatible provider end-to-end proof', () => {
  it('validates solely from the test registry with zero presence in shipped tables and rejects private DNS', async () => {
    const adapter = acmeAdapter();
    const registry = acmeRegistry(adapter);

    expect(adapter.model).toBeUndefined();
    expect(adapter.models).toBeUndefined();
    expect(adapterErrors(adapter)).toEqual([]);
    expect(catalogPolicyErrors(registry)).toEqual([]);
    expect(validateRegistry(registry).adapters.map(item => item.id)).toEqual([ACME_ID]);
    expect(validateLegacyRegistry(registry).adapters.map(item => item.id)).toEqual([ACME_ID]);
    expect(effectiveModelScore(adapter.id, ACME_MODEL, bundledModels)).toBeGreaterThanOrEqual(0);
    expect(isDeclarativeAdapter(adapter)).toBe(true);
    expect(isSupportedAdapter(adapter)).toBe(true);
    expect(isSupportedRuntimeAdapter(ACME_ID, registry)).toBe(true);

    // Zero hardcoded presence in shipped registries, installer tables, vault, consent, or migrations.
    expect(knownAdapters.has(ACME_ID)).toBe(false);
    expect(migratedAdapters.has(ACME_ID)).toBe(false);
    expect(Object.hasOwn(PROVIDERS, ACME_ID)).toBe(false);
    expect(isVaultProvider(ACME_ID)).toBe(false);
    expect(Object.hasOwn(PROVIDER_DIRECT_ORIGINS, ACME_ID)).toBe(false);
    expect(Object.hasOwn(bundledRegistry.openAiMigrations ?? {}, ACME_ID)).toBe(false);
    expect(Object.hasOwn(bundledRegistry.declarativeMigrations ?? {}, ACME_ID)).toBe(false);
    expect(DATA_SHARING_POLICIES.some(policy => policy.provider === ACME_ID)).toBe(false);
    expect(registryDataSharingPolicies(registry).map(policy => policy.provider)).toEqual([ACME_ID]);
    expect(declarativeSquireStore(adapter)).toEqual({
      service: ACME_ID,
      label: DECLARATIVE_STORE_LABEL,
      api_hosts: [ACME_HOST],
      auth_shape: 'bearer'
    });

    // SSRF / private DNS protection remains active for unknown declarative providers.
    const privateLookup = vi.spyOn(declarativeTransport, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    const requestSpy = vi.spyOn(declarativeTransport, 'request');
    const source = new DeclarativeApi(ACME_ID, {
      directory,
      registry: () => registry,
      loadGrant: async () => ({ base_url: ACME_ORIGIN, token: ACME_SYNTHETIC_KEY })
    });
    try {
      await expect(source.complete({
        model: ACME_ID,
        cwd: directory,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
        stream: false
      }, AbortSignal.timeout(2000))).rejects.toMatchObject({
        code: 'refused',
        message: expect.stringContaining('not a public IP')
      });
      expect(privateLookup).toHaveBeenCalled();
      expect(requestSpy).not.toHaveBeenCalled();
    } finally {
      await source.close();
    }
  });

  it('proves clean-profile automatic discovery via wizard(), BrowserSquire capture, 0o600 grant, and live tool round trip', async () => {
    const adapter = acmeAdapter();
    const registry = acmeRegistry(adapter);

    const upstream = await startLocalUpstream(handleWeatherAndSmokeCompletion);

    const browser = createSimulatedBrowserSquire({ directory, registry: () => registry });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let daemonPort: number | undefined;
    const verifiedUnavailable: string[][] = [];

    await wizard(undefined, {
      preflight: async () => {},
      chooseHarness: async () => undefined,
      loadRegistry: async () => ({ registry, origin: 'remote' }),
      installedSources: async () => '',
      approveDataSharing,
      createSquire: () => browser.squire,
      connectSquire: async ({ squire }) => { await squire?.connect(); },
      setup,
      setupFallbacks,
      installService: async (adapters, opts) => {
        expect(adapters).toEqual([ACME_ID]);
        expect(opts?.registry).toEqual(registry);
        const daemon = await startLocalDaemon(() => registry, directory);
        daemonPort = daemon.port;
        await writeFile(join(directory, 'installed-port.json'), JSON.stringify(daemon.port), { mode: 0o600 });
      },
      checkService,
      checkServiceSources: async () => {},
      checkFallbackServices: async (unavailable, port, notify, adapters, wait) => {
        await checkFallbackServices(unavailable, port, notify, adapters, wait);
        verifiedUnavailable.push([...unavailable]);
      },
      smokeTest,
      resumeBackground: async () => {},
      connectHarnesses: async () => []
    });

    logSpy.mockRestore();
    expect(daemonPort).toBeGreaterThan(0);
    expect(verifiedUnavailable).toEqual([[]]);

    // Browser capture ran once for the unknown provider and wrote a normal mode-0600 grant file (no vault file).
    expect(browser.providerSessions).toHaveLength(1);
    expect(browser.providerSessions[0]!.url).toBe(ACME_SIGNUP);
    expect((await stat(join(directory, `${ACME_ID}.json`))).mode & 0o777).toBe(0o600);
    expect(await readDeclarativeProviderGrant(ACME_ID, directory)).toEqual({
      base_url: ACME_ORIGIN,
      token: ACME_SYNTHETIC_KEY
    });
    await expect(access(vaultPath(directory))).rejects.toThrow();

    // Consent receipt recorded via registryDataSharingPolicies.
    expect(await readDataSharingConsent(directory, [ACME_ID], [declarativeDataSharingPolicy(adapter)])).toEqual([ACME_ID]);

    // Complete a multi-turn tool call directly against the live daemon started by wizard().
    await runLiveDaemonToolRoundTrip(daemonPort!, directory, 'grunt');

    // All upstream calls used Bearer token, pinned public IP, and exact TLS servername.
    expect(upstream.seenRequests.length).toBeGreaterThanOrEqual(5);
    expect(upstream.seenRequests.every(req => req.auth === `Bearer ${ACME_SYNTHETIC_KEY}`)).toBe(true);
    expect(upstream.transportChecks.every(check => check.lookupHost === ACME_HOST && check.servername === ACME_HOST && check.hostname === ACME_PUBLIC_IP)).toBe(true);
  });

  it('proves clean-profile explicit wizard(unknownId) add, verification pass, and live tool round trip without hardcoded tables', async () => {
    const adapter = acmeAdapter();
    const registry = acmeRegistry(adapter);

    const upstream = await startLocalUpstream(handleWeatherAndSmokeCompletion);

    const browser = createSimulatedBrowserSquire({ directory, registry: () => registry });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    let daemonPort: number | undefined;
    const verifiedUnavailable: string[][] = [];

    await wizard(ACME_ID, {
      preflight: async () => {},
      loadRegistry: async () => ({ registry, origin: 'remote' }),
      approveDataSharing,
      createSquire: () => browser.squire,
      connectSquire: async ({ squire }) => { await squire?.connect(); },
      setup,
      setupFallbacks,
      installService: async (adapters, opts) => {
        expect(adapters).toContain(ACME_ID);
        expect(opts?.registry).toEqual(registry);
        const daemon = await startLocalDaemon(() => registry, directory);
        daemonPort = daemon.port;
        await writeFile(join(directory, 'installed-port.json'), JSON.stringify(daemon.port), { mode: 0o600 });
      },
      checkService,
      checkFallbackServices: async (unavailable, port, notify, adapters, wait) => {
        await checkFallbackServices(unavailable, port, notify, adapters, wait);
        verifiedUnavailable.push([...unavailable]);
      },
      smokeTest,
      resumeBackground: async () => {}
    });

    logSpy.mockRestore();
    expect(daemonPort).toBeGreaterThan(0);
    // Explicit add must pass checkFallbackServices rather than silently reporting skipped.
    expect(verifiedUnavailable).toEqual([[]]);
    expect(browser.providerSessions).toHaveLength(1);
    expect((await stat(join(directory, `${ACME_ID}.json`))).mode & 0o777).toBe(0o600);
    expect(await readDeclarativeProviderGrant(ACME_ID, directory)).toEqual({
      base_url: ACME_ORIGIN,
      token: ACME_SYNTHETIC_KEY
    });

    // Complete a multi-turn tool call directly against the live daemon started by wizard(unknownId).
    await runLiveDaemonToolRoundTrip(daemonPort!, directory, ACME_ID);
    expect(upstream.seenRequests.filter(req => req.url === '/v1/chat/completions').length).toBeGreaterThanOrEqual(3);
  });

  it.each([false, true])('completes a multi-turn tool call and final answer through createLocalApp (stream=%s)', async stream => {
    const adapter = acmeAdapter({ declarative: { stream } });
    const registry = acmeRegistry(adapter);
    const seenCompletionPayloads: Record<string, unknown>[] = [];

    await startLocalUpstream((req, res, body) => {
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(standardCatalogPayload()));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const payload = JSON.parse(body) as {
          model: string;
          stream?: boolean;
          messages: { role: string; content: string; tool_call_id?: string }[];
          tools?: Tool[];
        };
        seenCompletionPayloads.push(payload);
        expect(payload.model).toBe(ACME_MODEL);
        expect(Boolean(payload.stream)).toBe(stream);

        const toolResult = payload.messages.find(message => message.role === 'tool');
        if (!toolResult && payload.tools?.length) {
          if (stream) {
            writeSse(res, [
              { model: ACME_MODEL, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_weather_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Bos' } }] }, finish_reason: null }] },
              { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ton","unit":"c"}' } }] }, finish_reason: null }] },
              { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
              { choices: [], usage: { prompt_tokens: 24, completion_tokens: 11, total_cost: 0 } }
            ]);
          } else {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
              model: ACME_MODEL,
              choices: [{
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [{ id: 'call_weather_1', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":"Boston","unit":"c"}' } }]
                }
              }],
              usage: { prompt_tokens: 24, completion_tokens: 11, total_cost: 0 }
            }));
          }
          return;
        }

        if (!payload.tools?.length) {
          if (stream) {
            writeSse(res, [
              { model: ACME_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: 'Streaming ' }, finish_reason: null }] },
              { choices: [{ index: 0, delta: { content: 'live ' }, finish_reason: null }] },
              { choices: [{ index: 0, delta: { content: 'chunks!' }, finish_reason: null }] },
              { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
              { choices: [], usage: { prompt_tokens: 10, completion_tokens: 6, total_cost: 0 } }
            ]);
          } else {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
              model: ACME_MODEL,
              choices: [{ finish_reason: 'stop', message: { content: 'Plain answer!' } }],
              usage: { prompt_tokens: 10, completion_tokens: 4, total_cost: 0 }
            }));
          }
          return;
        }

        // Verify the client's tool result reached upstream intact.
        expect(toolResult!.tool_call_id).toBe('call_weather_1');
        expect(toolResult!.content).toBe('{"temp":18,"condition":"sunny"}');

        if (stream) {
          writeSse(res, [
            { model: ACME_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: 'It is 18C ' }, finish_reason: null }] },
            { choices: [{ index: 0, delta: { content: 'and sunny in Boston.' }, finish_reason: null }] },
            { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
            { choices: [], usage: { prompt_tokens: 45, completion_tokens: 12, total_cost: 0 } }
          ]);
        } else {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            model: ACME_MODEL,
            choices: [{ finish_reason: 'stop', message: { content: 'It is 18C and sunny in Boston.' } }],
            usage: { prompt_tokens: 45, completion_tokens: 12, total_cost: 0 }
          }));
        }
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    // Provision from an empty profile via BrowserSquire + setup().
    const browser = createSimulatedBrowserSquire({ directory, registry: () => registry });
    await setup(() => {}, [ACME_ID], { squire: browser.squire, directory, registry: () => registry });
    expect(browser.providerSessions).toHaveLength(1);

    const sources = configure({ GRUNT_CONFIG_DIR: directory }, () => registry);
    cleanups.push(() => sources.close());
    const app = createLocalApp(sources);

    // Streaming adapter must advertise reportsOutput so incremental SSE deltas stream live.
    expect(sources.sources.find(item => item.id === ACME_ID)?.reportsOutput).toBe(stream);

    // Turn 1: model emits validated tool call.
    const turn1 = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt',
        cwd: directory,
        stream,
        messages: [{ role: 'user', content: 'What is the weather in Boston?' }],
        tools: [weatherTool]
      })
    });
    expect(turn1.status).toBe(200);
    expect(turn1.headers.get('x-grunt-source')).toBe(ACME_ID);
    expect(turn1.headers.get('x-grunt-model')).toBe(ACME_MODEL);

    let receivedCall: ToolCall;
    if (stream) {
      const frames = parseSseData(await turn1.text());
      const toolDelta = frames
        .flatMap(frame => (frame.choices as { delta?: { tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] } }[] | undefined) ?? [])
        .flatMap(choice => choice.delta?.tool_calls ?? []);
      expect(toolDelta.length).toBeGreaterThan(0);
      const id = toolDelta.find(item => item.id)?.id ?? '';
      const name = toolDelta.find(item => item.function?.name)?.function?.name ?? '';
      const args = toolDelta.map(item => item.function?.arguments ?? '').join('');
      receivedCall = { id, type: 'function', function: { name, arguments: args } };
    } else {
      const body = await turn1.json() as { choices: { finish_reason: string; message: { tool_calls: ToolCall[] } }[] };
      expect(body.choices[0]!.finish_reason).toBe('tool_calls');
      expect(body.choices[0]!.message.tool_calls).toHaveLength(1);
      receivedCall = body.choices[0]!.message.tool_calls[0]!;
    }
    expect(receivedCall).toEqual({
      id: 'call_weather_1',
      type: 'function',
      function: { name: 'lookup_weather', arguments: '{"city":"Boston","unit":"c"}' }
    });

    // Turn 2: send role: "tool" result and receive final answer.
    const turn2 = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt',
        cwd: directory,
        stream,
        messages: [
          { role: 'user', content: 'What is the weather in Boston?' },
          { role: 'assistant', content: null, tool_calls: [receivedCall] },
          { role: 'tool', tool_call_id: receivedCall.id, content: '{"temp":18,"condition":"sunny"}' }
        ],
        tools: [weatherTool]
      })
    });
    expect(turn2.status).toBe(200);
    expect(turn2.headers.get('x-grunt-source')).toBe(ACME_ID);

    if (stream) {
      const frames = parseSseData(await turn2.text());
      const contentChunks = frames
        .flatMap(frame => (frame.choices as { delta?: { content?: string } }[] | undefined) ?? [])
        .map(choice => choice.delta?.content)
        .filter((delta): delta is string => typeof delta === 'string' && delta.length > 0);
      expect(contentChunks.join('')).toBe('It is 18C and sunny in Boston.');
    } else {
      const body = await turn2.json() as { choices: { finish_reason: string; message: { content: string } }[] };
      expect(body.choices[0]!.finish_reason).toBe('stop');
      expect(body.choices[0]!.message.content).toBe('It is 18C and sunny in Boston.');
    }

    // Turn 3: text-only turn proves incremental live SSE emission when stream=true and plain JSON when stream=false.
    const turn3 = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'grunt',
        cwd: directory,
        stream,
        messages: [{ role: 'user', content: 'Say hi' }]
      })
    });
    expect(turn3.status).toBe(200);
    if (stream) {
      const frames = parseSseData(await turn3.text());
      const contentChunks = frames
        .flatMap(frame => (frame.choices as { delta?: { content?: string } }[] | undefined) ?? [])
        .map(choice => choice.delta?.content)
        .filter((delta): delta is string => typeof delta === 'string' && delta.length > 0);
      expect(contentChunks).toEqual(['Streaming ', 'live ', 'chunks!']);
    } else {
      const body = await turn3.json() as { choices: { finish_reason: string; message: { content: string } }[] };
      expect(body.choices[0]!.message.content).toBe('Plain answer!');
    }
    expect(seenCompletionPayloads).toHaveLength(3);
  });

  it.each([
    ['invalid JSON arguments (plain)', false, { id: 'call_bad_json', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":' } }],
    ['undeclared function name (plain)', false, { id: 'call_undeclared', type: 'function', function: { name: 'exec_shell', arguments: '{"cmd":"id"}' } }],
    ['schema violation (plain)', false, { id: 'call_bad_schema', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":123,"extra":true}' } }],
    ['schema violation (streaming)', true, { id: 'call_bad_stream_schema', type: 'function', function: { name: 'lookup_weather', arguments: '{"city":123,"extra":true}' } }]
  ])('rejects malformed tool calls through the local router: %s', async (_label, stream, badCall) => {
    const adapter = acmeAdapter({ declarative: { stream } });
    const registry = acmeRegistry(adapter);

    await startLocalUpstream((req, res) => {
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(standardCatalogPayload()));
        return;
      }
      if (stream) {
        writeSse(res, [
          { model: ACME_MODEL, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, ...badCall }] }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_cost: 0 } }
        ]);
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        model: ACME_MODEL,
        choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [badCall] } }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_cost: 0 }
      }));
    });

    const browser = createSimulatedBrowserSquire({ directory, registry: () => registry });
    await setup(() => {}, [ACME_ID], { squire: browser.squire, directory, registry: () => registry });

    const sources = configure({ GRUNT_CONFIG_DIR: directory }, () => registry);
    cleanups.push(() => sources.close());
    const app = createLocalApp(sources);

    const response = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ACME_ID,
        cwd: directory,
        stream,
        messages: [{ role: 'user', content: 'Check weather' }],
        tools: [weatherTool]
      })
    });
    expect(response.status).toBeGreaterThanOrEqual(500);
    const body = await response.json() as { choices?: unknown; error?: { code?: string } };
    expect(body.choices).toBeUndefined();
    expect(body.error?.code).toBe('upstream');
  });

  it.each(['error_event', 'socket_drop'] as const)(
    'prevents unsafe replay after partial streamed output (%s)',
    async failureMode => {
      const adapter = acmeAdapter({ declarative: { stream: true } });
      const registry = acmeRegistry(adapter);

      let resolveFirstDelta!: () => void;
      const firstDeltaReceived = new Promise<void>(resolve => { resolveFirstDelta = resolve; });
      let completionAttempts = 0;
      await startLocalUpstream(async (req, res) => {
        if (req.url === '/v1/models') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(standardCatalogPayload()));
          return;
        }
        completionAttempts++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders?.();
        res.write(`data: ${JSON.stringify({
          model: ACME_MODEL,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Partial answer before failure ' }, finish_reason: null }]
        })}\n\n`);
        if (failureMode === 'error_event') {
          res.write(`data: ${JSON.stringify({
            error: { type: 'server_error', code: 'upstream_stream_error', message: 'mid-stream error' }
          })}\n\n`);
          res.end();
        } else {
          // Wait until the client observer actually receives the first delta, then destroy the upstream socket.
          await firstDeltaReceived;
          res.destroy();
        }
      });

      const browser = createSimulatedBrowserSquire({ directory, registry: () => registry });
      await setup(() => {}, [ACME_ID], { squire: browser.squire, directory, registry: () => registry });

      const acmeSource = new DeclarativeApi(ACME_ID, { directory, registry: () => registry });
      const backup = {
        id: 'backup',
        available: async () => true,
        complete: vi.fn(async () => ({ text: 'must never replay' }))
      };
      const pool = new Sources([acmeSource, backup]);
      cleanups.push(async () => {
        await pool.close();
        await acmeSource.close();
      });

      const emitted: string[] = [];
      const err = await pool.complete(
        {
          model: 'grunt',
          cwd: directory,
          messages: [{ role: 'user', content: 'Stream an answer' }],
          tools: [],
          stream: true
        },
        AbortSignal.timeout(3000),
        (_source, text) => {
          emitted.push(text);
          resolveFirstDelta();
          return true;
        }
      ).catch(error => error);

      expect(acmeSource.reportsOutput).toBe(true);
      expect(emitted).toEqual(['Partial answer before failure ']);
      expect(err).toBeInstanceOf(SourceError);
      expect((err as SourceError).replay).toBe('unsafe');
      expect(canReplay(err as SourceError)).toBe(false);
      expect(completionAttempts).toBe(1);
      expect(backup.complete).not.toHaveBeenCalled();
    }
  );

  it('propagates AbortSignal cleanly during setup (catalog probe and browser signup) and in-flight completion', async () => {
    const adapter = acmeAdapter();
    const registry = acmeRegistry(adapter);

    // 1. Abort during BrowserSquire browser signup leaves no grant file behind.
    await startLocalUpstream((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(standardCatalogPayload()));
    });
    const signupAbort = new AbortController();
    const hangingBrowser = createSimulatedBrowserSquire({
      directory,
      registry: () => registry,
      signal: signupAbort.signal,
      hangDuringObserve: true,
      onProviderOpen: () => {
        queueMicrotask(() => signupAbort.abort(new Error('user cancelled signup')));
      }
    });
    await expect(setup(() => {}, [ACME_ID], {
      squire: hangingBrowser.squire,
      directory,
      registry: () => registry,
      signal: signupAbort.signal
    })).rejects.toThrow();
    await expect(access(join(directory, `${ACME_ID}.json`))).rejects.toThrow();
    expect(hangingBrowser.squire.stagedGrant(ACME_ID)).toBeUndefined();

    // 2. Abort during in-flight reuse probe in setupDeclarativeApi stops before connect() or signup().
    const workingBrowser = createSimulatedBrowserSquire({ directory, registry: () => registry });
    await setup(() => {}, [ACME_ID], { squire: workingBrowser.squire, directory, registry: () => registry });

    // Replace upstream with a hanging /v1/models check to test abort during reuse probe.
    while (cleanups.length) await cleanups.pop()!();
    const probeAbort = new AbortController();
    await startLocalUpstream((req, res) => {
      if (req.url === '/v1/models') {
        res.on('close', () => { if (!res.writableEnded) res.end(); });
        setTimeout(() => probeAbort.abort(new Error('cancelled during reuse probe')), 25);
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    const connectSpy = vi.fn(async () => {});
    const signupSpy = vi.fn(async () => {});
    await expect(setupDeclarativeApi(adapter, {
      directory,
      registry: () => registry,
      squire: {
        credentials: { list: vi.fn(async () => []), grant: vi.fn() },
        runs: { start: vi.fn(), get: vi.fn() },
        signup: signupSpy
      },
      connect: connectSpy,
      notify: () => {},
      background: false,
      signal: probeAbort.signal
    })).rejects.toThrow(/cancelled during reuse probe|Abort/i);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(signupSpy).not.toHaveBeenCalled();

    // 3. Abort during in-flight completion cancels upstream promptly.
    while (cleanups.length) await cleanups.pop()!();
    let upstreamAborted = false;
    await startLocalUpstream((req, res) => {
      if (req.url === '/v1/models') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(standardCatalogPayload()));
        return;
      }
      res.on('close', () => { if (!res.writableEnded) upstreamAborted = true; });
      // Never respond so caller cancellation must abort the in-flight request.
    });
    const sources = configure({ GRUNT_CONFIG_DIR: directory }, () => registry);
    cleanups.push(() => sources.close());
    const completionAbort = new AbortController();
    const timer = setTimeout(() => completionAbort.abort(new Error('caller cancelled completion')), 50);
    try {
      await expect(sources.complete({
        model: ACME_ID,
        cwd: directory,
        messages: [{ role: 'user', content: 'Wait forever' }],
        tools: [],
        stream: false
      }, completionAbort.signal)).rejects.toThrow(/caller cancelled completion|Abort/i);
    } finally {
      clearTimeout(timer);
    }
    await vi.waitFor(() => expect(upstreamAborted).toBe(true), { timeout: 1000 });
  });

  it('classifies HTTP 429 quota without clearing the saved grant, blocks retired/expired entries, and reuses saved grants on repeat setup', async () => {
    const adapter = acmeAdapter();
    let currentRegistry = acmeRegistry(adapter);
    let quotaLimited = false;

    const upstream = await startLocalUpstream((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/v1/models') {
        res.end(JSON.stringify(standardCatalogPayload()));
        return;
      }
      if (quotaLimited) {
        res.writeHead(429, { 'Retry-After': '45' });
        res.end(JSON.stringify({ error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: 'Quota exceeded' } }));
        return;
      }
      res.end(JSON.stringify({
        model: ACME_MODEL,
        choices: [{ finish_reason: 'stop', message: { content: 'Acme healthy' } }],
        usage: { prompt_tokens: 9, completion_tokens: 3, total_cost: 0 }
      }));
    });

    // Initial clean setup captures key once.
    const firstBrowser = createSimulatedBrowserSquire({ directory, registry: () => currentRegistry });
    const firstOutcome = await setupFallbacks({
      directory,
      adapters: [ACME_ID],
      registry: () => currentRegistry,
      squire: firstBrowser.squire,
      run: async () => {},
      notify: () => {}
    });
    expect(firstOutcome.unavailable).toEqual([]);
    expect(firstBrowser.providerSessions).toHaveLength(1);

    // Repeat setup reuses the saved 0o600 grant with zero extra browser sessions.
    const secondBrowser = createSimulatedBrowserSquire({ directory, registry: () => currentRegistry });
    const notifications: string[] = [];
    const secondOutcome = await setupFallbacks({
      directory,
      adapters: [ACME_ID],
      registry: () => currentRegistry,
      squire: secondBrowser.squire,
      run: async () => {},
      notify: line => notifications.push(line)
    });
    expect(secondOutcome.unavailable).toEqual([]);
    expect(secondBrowser.providerSessions).toHaveLength(0);
    expect(notifications).toContain(`${ACME_ID}: declarative free route reused`);

    // Quota exhaustion maps to HTTP 429 / quota and leaves the saved grant intact and alive.
    const sources = configure({ GRUNT_CONFIG_DIR: directory }, () => currentRegistry);
    cleanups.push(() => sources.close());
    const app = createLocalApp(sources);

    quotaLimited = true;
    const limited = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ACME_ID,
        cwd: directory,
        stream: false,
        messages: [{ role: 'user', content: 'Hello' }]
      })
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('45');
    expect(await hasDeadKey(directory, ACME_ID)).toBe(false);
    expect(await readDeclarativeProviderGrant(ACME_ID, directory)).toEqual({
      base_url: ACME_ORIGIN,
      token: ACME_SYNTHETIC_KEY
    });

    // After quota lifts, explicit request works using the same saved grant.
    quotaLimited = false;
    const recovered = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ACME_ID,
        cwd: directory,
        stream: false,
        messages: [{ role: 'user', content: 'Hello again' }]
      })
    });
    expect(recovered.status).toBe(200);
    expect(((await recovered.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe('Acme healthy');

    // Remote retirement (status: inactive, retired list, or past expires) immediately blocks routing and setup with zero outbound traffic.
    for (const retiredRegistry of [
      acmeRegistry(acmeAdapter({ status: 'inactive' })),
      { version: 1 as const, published: new Date(Date.parse(currentRegistry.published) + 10_000).toISOString(), adapters: [], retired: [ACME_ID] },
      acmeRegistry(acmeAdapter({ expires: dayOffset(-2) }))
    ]) {
      currentRegistry = retiredRegistry;
      const callsBefore = upstream.seenRequests.length;
      const blocked = await app.request('http://127.0.0.1:8788/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: ACME_ID,
          cwd: directory,
          stream: false,
          messages: [{ role: 'user', content: 'Should not route' }]
        })
      });
      expect(blocked.status).toBeGreaterThanOrEqual(400);
      expect(upstream.seenRequests.length).toBe(callsBefore);

      const thirdBrowser = createSimulatedBrowserSquire({ directory, registry: () => currentRegistry });
      await expect(setup(() => {}, [ACME_ID], {
        squire: thirdBrowser.squire,
        directory,
        registry: () => currentRegistry
      })).rejects.toThrow(/retired/i);
      expect(thirdBrowser.providerSessions).toHaveLength(0);
    }

    // Sanity check grant file is still readable JSON on disk (never leaked or corrupted).
    const rawGrant = JSON.parse(await readFile(join(directory, `${ACME_ID}.json`), 'utf8')) as { base_url: string; token: string };
    expect(rawGrant).toEqual({ base_url: ACME_ORIGIN, token: ACME_SYNTHETIC_KEY });
  });
});
