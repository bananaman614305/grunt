import { afterEach, expect, it, vi } from 'vitest';
import { bundledRegistry, isDeclarativeAppAdapter, resolveRegistryMigrations } from '../registry.js';
import * as sandbox from './app-sandbox.js';
import { openCodeApp } from './opencode-app.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('migrates the OpenCode installer to an ACP app while preserving its pool and policy', () => {
  const legacy = bundledRegistry.adapters.find(adapter => adapter.id === 'opencode')!;
  const migrated = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === legacy.id);
  expect(migrated).not.toHaveProperty('weight');
  expect(migrated).toMatchObject({
    id: legacy.id, install: 'declarative:app',
    declarativeApp: { transport: { type: 'acp' }, mcpToolProxy: 'acp-http', policyVersion: '2026-11-15' },
  });
  expect(migrated?.model).toBeUndefined();
  expect(legacy.install).toBe('npm:opencode-ai');
});

it('keeps a formerly free configured model unavailable when its live price changes', async () => {
  const installed = resolveRegistryMigrations(bundledRegistry).adapters.find(adapter => adapter.id === 'opencode');
  if (!isDeclarativeAppAdapter(installed)) throw new Error('Missing OpenCode app migration');
  vi.spyOn(sandbox, 'readAppState').mockResolvedValue({
    version: 1, binaryRelPath: 'opencode', installedAt: '2026-12-06T00:00:00Z',
    installerFingerprint: sandbox.installerFingerprint(installed.declarativeApp.installer),
  });
  vi.spyOn(sandbox, 'resolveInstalledBinary').mockResolvedValue('/app/pkg/opencode');
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    opencode: { models: {
      'big-pickle': { id: 'big-pickle', cost: { input: 1, output: 1 }, limit: { context: 200000 } },
      'deepseek-v4.1-flash-free': { id: 'deepseek-v4.1-flash-free', cost: { input: 0, output: 0 }, limit: { context: 200000 } },
    } },
  })));
  const source = openCodeApp('/tmp', () => ['big-pickle']);
  try {
    await expect(source.available()).resolves.toBe(false);
    await expect(source.complete({
      model: 'opencode', cwd: '/tmp', messages: [{ role: 'user', content: 'Say OK' }], tools: [], stream: false,
    }, AbortSignal.timeout(2000))).rejects.toThrow(/no allowlisted free models/);
  } finally {
    await source.close();
  }
});
