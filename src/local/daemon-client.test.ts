import { once } from 'node:events';
import { appendFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { bundledRuntimeRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { installedPort, PROVIDER_DISPLAY_NAMES, providerDisplayName, registryDisplayNames } from './daemon-client.js';
import { start } from './main.js';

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
  expect(['exaone', 'orcarouter', 'cheapllm'].map(providerDisplayName)).toEqual([
    'EXAONE API Platform',
    'OrcaRouter',
    'CheapLLM'
  ]);
  expect(providerDisplayName('cloudflare')).toBe('Cloudflare Workers AI Gemma 4');
  expect(providerDisplayName('kilo')).toBe('Kilo');
  expect(providerDisplayName('opencode')).toBe('OpenCode');
  expect(providerDisplayName('tokenharbor')).toBe('TokenHarbor');
  expect(providerDisplayName('millionseek')).toBe('MillionSeek');
  expect(providerDisplayName('apinex')).toBe('APInex');
  for (const retired of ['kenari', 'fikra', 'goedel', 'aperture-ai', 'reflection-beam']) {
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

it('accepts whitespace-padded numeric GRUNT_PORT at daemon startup while rejecting blank values', async () => {
  const dir = await directory();
  expect(() => start({
    GRUNT_CONFIG_DIR: dir,
    GRUNT_PORT: '   ',
    GRUNT_SOURCES: '',
    GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0',
    GRUNT_POSTHOG_KEY: ''
  })).toThrow('Invalid GRUNT_PORT');

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  const running = start({
    GRUNT_CONFIG_DIR: dir,
    GRUNT_PORT: `  ${port}\n`,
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
});
