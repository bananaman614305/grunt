import { expect, it } from 'vitest';
import { bundledRuntimeRegistry } from '../registry.js';
import type { Registry } from '../registry.js';
import { PROVIDER_DISPLAY_NAMES, providerDisplayName, registryDisplayNames } from './daemon-client.js';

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
