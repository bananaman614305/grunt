import { once } from 'node:events';
import { appendFile, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRuntimeRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { fetchObservation, fetchStatus, installedPort, MAX_OBSERVATION_BYTES, parseStatus, PROVIDER_DISPLAY_NAMES, providerDisplayName, registryDisplayNames } from './daemon-client.js';
import { runningRuntimeVersion } from './runtime-version.js';
import { DeclarativeApi } from './declarative-api.js';
import { start } from './main.js';
import { SourceError } from './source-contract.js';

const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'grunt-daemon-client-'));
  directories.push(path);
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

it('derives declarative display names from registry metadata while keeping builtin overrides and dropping retired entries', () => {
  expect(['exaone', 'orcarouter', 'bazaarlink', 'nararouter'].map(providerDisplayName)).toEqual([
    'EXAONE API Platform',
    'OrcaRouter',
    'BazaarLink',
    'NaraRouter'
  ]);
  expect(providerDisplayName('cloudflare')).toBe('Cloudflare Workers AI Gemma 4');
  expect(providerDisplayName('kilo')).toBe('Kilo');
  expect(providerDisplayName('opencode')).toBe('OpenCode');
  expect(providerDisplayName('tokenharbor')).toBe('TokenHarbor');
  expect(providerDisplayName('millionseek')).toBe('MillionSeek');
  expect(providerDisplayName('aperture-ai')).toBe('Aperture AI daily free models');
  for (const retired of ['apinex', 'kenari', 'fikra', 'goedel', 'reflection-beam', 'cheapllm', 'openference']) {
    expect(PROVIDER_DISPLAY_NAMES).not.toHaveProperty(retired);
    expect(providerDisplayName(retired)).toBe(retired);
  }
  const synced: Registry = {
    ...bundledRuntimeRegistry,
    adapters: [
      ...bundledRuntimeRegistry.adapters,
      {
        id: 'synced-api',
        kind: 'model',
        modalities: ['text'],
        status: 'active',
        install: 'declarative:openai',
        signup: 'https://example.com/signup',
        declarative: {
          name: 'Synced Declarative API',
          origin: 'https://api.example.com',
          compatibleApi: { catalog: { freeZeroPrice: 'models_catalog' } }
        }
      },
      {
        id: 'synced-app',
        kind: 'model',
        modalities: ['text'],
        status: 'active',
        install: 'declarative:app',
        signup: 'https://example.com/app',
        declarativeApp: {
          name: 'Synced Declarative App',
          execution: 'inference',
          binary: 'synced-app',
          install: { type: 'npm', package: 'synced-app', version: '1.0.0', integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' },
          auth: { type: 'none' },
          driver: { type: 'argv', args: ['run'] }
        }
      }
    ]
  };
  expect(registryDisplayNames(synced)).toMatchObject({
    'synced-api': 'Synced Declarative API',
    'synced-app': 'Synced Declarative App'
  });
});

it('falls back to 8788 only when installed-port.json is absent, rejects file config dirs, and bounds growing files', async () => {
  const dir = await directory();
  expect(await installedPort({ GRUNT_CONFIG_DIR: dir })).toBe(8788);

  const fileAsDir = join(dir, 'regular-file');
  await writeFile(fileAsDir, '', { mode: 0o600 });
  await expect(installedPort({ GRUNT_CONFIG_DIR: fileAsDir })).rejects.toThrow('Cannot read installed Grunt port');

  const portFile = join(dir, 'installed-port.json');
  await writeFile(portFile, '18791\n', { mode: 0o600 });
  expect(await installedPort({ GRUNT_CONFIG_DIR: dir })).toBe(18791);

  const sample = await open(portFile, 'r');
  const proto = Object.getPrototypeOf(sample) as { stat: (...args: unknown[]) => Promise<unknown> };
  await sample.close();
  const realStat = proto.stat;
  let grew = false;
  vi.spyOn(proto, 'stat').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    const result = await realStat.apply(this, args);
    if (!grew) {
      grew = true;
      await appendFile(portFile, ' '.repeat(40));
    }
    return result;
  });
  await expect(installedPort({ GRUNT_CONFIG_DIR: dir })).rejects.toThrow('Invalid saved Grunt port');
});

it('bounds daemon observation payloads in fetchObservation and runningRuntimeVersion', async () => {
  const oversized = `{"version":1,"daemon":{"version":"1.2.3"},"pad":"${'x'.repeat(1024)}"}`;
  await expect(fetchObservation({
    port: 8788,
    maxBytes: 256,
    fetcher: async () => new Response(oversized, { status: 200, headers: { 'Content-Type': 'application/json' } })
  })).rejects.toThrow('Response body too large');

  const hugeHeader = async () => new Response('{}', {
    status: 200,
    headers: { 'Content-Length': String(MAX_OBSERVATION_BYTES + 1) }
  });
  await expect(runningRuntimeVersion(8788, undefined, hugeHeader)).resolves.toBeUndefined();
  await expect(fetchStatus({
    port: 8788,
    fetcher: async () => new Response('x'.repeat(200_000), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })).rejects.toThrow('Local status response too large');
});

it('keeps bounded shared capacity counters without exposing scope identifiers or inventing usage', () => {
  const until = 1_800_000_000_000;
  const usage = {
    from: until - 60_000, until, complete: false,
    attempts: 4, passed: 1, failed: 2, cancelled: 1, rateLimited: 2,
    inputTokens: 50, outputTokens: 0, knownInput: 2, unknownInput: 2, knownOutput: 0, unknownOutput: 4
  };
  const parse = (capacityUsage?: unknown) => parseStatus({
    version: 1, updatedAt: until, activeRequests: 0, sources: [{ id: 'kilo', active: 0, state: 'ready', capacityUsage }]
  }).sources[0]!;
  expect(parse()).not.toHaveProperty('capacityUsage');
  expect(parse(usage)).toHaveProperty('capacityUsage', usage);
  expect(JSON.stringify(parse({ ...usage, scopeKey: 'private-key' }))).not.toContain('private-key');
  for (const invalid of [{ complete: 'yes' }, { from: until + 1 }, { rateLimited: 3 }, { passed: -1 },
    { attempts: 5 }, { unknownOutput: 0 }, { inputTokens: 2 ** 54 }, { outputTokens: 0.1 }]) {
    expect(parse({ ...usage, ...invalid })).not.toHaveProperty('capacityUsage');
  }
});

it('accepts only decimal digits in GRUNT_PORT at startup', async () => {
  const dir = await directory();
  for (const invalid of ['   ', '18801.5', '  18801\n', '18801.0', '0x4971']) {
    expect(() => start({
      GRUNT_CONFIG_DIR: dir,
      GRUNT_PORT: invalid,
      GRUNT_SOURCES: '',
      GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0',
      GRUNT_POSTHOG_KEY: ''
    })).toThrow('Invalid GRUNT_PORT');
  }

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  const startupParent = await directory();
  const subDir = process.platform === 'win32' ? startupParent : join(startupParent, 'dir\\name');
  const running = start({
    GRUNT_CONFIG_DIR: subDir,
    GRUNT_PORT: String(port),
    GRUNT_SOURCES: '',
    GRUNT_REGISTRY_URL: 'http://127.0.0.1:0/registry',
    GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0',
    GRUNT_POSTHOG_KEY: ''
  });
  try {
    const response = await vi.waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/observe`);
      expect(res.ok).toBe(true);
      return res;
    });
    expect(await response.json()).toMatchObject({ daemon: { config: { port } } });
  } finally {
    await running.close();
  }
  if (process.platform !== 'win32') {
    expect(await readdir(startupParent)).toEqual(['dir\\name']);
  }
});

it('stops accepting new HTTP requests immediately when close begins during a stalled fleet upload and drains install-id writes', async () => {
  const dir = await directory();
  vi.spyOn(DeclarativeApi.prototype, 'available').mockResolvedValue(true);
  vi.spyOn(DeclarativeApi.prototype, 'complete').mockRejectedValueOnce(new SourceError('upstream', 'HTTP 503'));

  let pingStarted!: () => void;
  const stalledPing = new Promise<void>(resolve => { pingStarted = resolve; });
  const uploadServer = createHttpServer((req, res) => {
    if (req.url?.startsWith('/v4/ping')) {
      pingStarted();
      return;
    }
    res.writeHead(304).end();
  });
  uploadServer.listen(0, '127.0.0.1');
  await once(uploadServer, 'listening');
  const uploadPort = (uploadServer.address() as { port: number }).port;

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const running = start({
    GRUNT_CONFIG_DIR: dir,
    GRUNT_PORT: String(port),
    GRUNT_SOURCES: 'zro',
    GRUNT_SIGNALS_URL: `http://127.0.0.1:${uploadPort}/v4/signals.json`,
    GRUNT_POSTHOG_KEY: 'phc_test_stalled_fleet',
    GRUNT_POSTHOG_HOST: `http://127.0.0.1:${uploadPort}`,
    GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0'
  });
  try {
    await vi.waitFor(async () => {
      const res = await fetch(`http://127.0.0.1:${port}/v1/observe`);
      expect(res.ok).toBe(true);
    });
    await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'zro', cwd: dir, stream: false, messages: [{ role: 'user', content: 'hi' }] })
    });
    vi.advanceTimersByTime(15_000);
    await stalledPing;

    const closing = running.close();
    await expect(fetch(`http://127.0.0.1:${port}/v1/observe`)).rejects.toThrow();
    await closing;
    expect(await readFile(join(dir, 'registry-install'), 'utf8')).toMatch(/^[0-9a-f]{32}$/);
  } finally {
    vi.useRealTimers();
    uploadServer.closeAllConnections();
    await new Promise<void>(resolve => uploadServer.close(() => resolve()));
  }
});
