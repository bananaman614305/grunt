import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createServer as httpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const buildScriptPath = join(repoRoot, 'scripts/build.mjs');
const registryPath = join(repoRoot, 'registry/adapters.json');

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

async function prepareStandaloneDaemon(targetPath: string) {
  await mkdir(dirname(targetPath), { recursive: true });
  // Always build fresh from current source so bundle tests never reuse stale dist/.
  execFileSync(process.execPath, [buildScriptPath, '--daemon-only', targetPath], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
}

async function freePort(): Promise<number> {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  return port;
}

it('standalone daemon bundle has no unresolved relative require calls', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grunt-daemon-audit-')));
  tempDirs.push(root);
  const daemonPath = join(root, 'daemon.mjs');
  await prepareStandaloneDaemon(daemonPath);

  const bundle = await readFile(daemonPath, 'utf8');
  const relativeRequires = [...bundle.matchAll(/(?<![\w$])(?:[\w$]*require\d*)\(\s*['"]\.{1,2}\/[^'"]*['"]\s*\)/g)]
    .map(match => match[0]);
  expect(relativeRequires).toEqual([]);
  expect(bundle).not.toContain('./impl/format');
});

it.each([0, 1])('standalone daemon honors fleet signup weight %i during recovery without node_modules', async signupWeight => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grunt-daemon-jsonc-umd-')));
  tempDirs.push(root);
  const entry = join(root, 'dist/local/daemon.mjs');
  const registry = join(root, 'dist/registry/adapters.json');
  await prepareStandaloneDaemon(entry);
  await mkdir(dirname(registry), { recursive: true });
  await copyFile(registryPath, registry);

  const port = await freePort();
  const overlay = httpServer((_req, res) => res.end(JSON.stringify({
    generatedAt: new Date().toISOString(), routes: { zro: { fast: { distinctInstalls: 3 }, fleetMultiplier: 1, signupWeight } }
  }))).listen(0, '127.0.0.1');
  await once(overlay, 'listening');
  const expected = signupWeight ? 'grunt routes: opening zro' : 'grunt routes: no unopened providers left';
  const child = spawn(process.execPath, ['--no-addons', entry, 'daemon'], {
    cwd: root,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'xdg'),
      GRUNT_CONFIG_DIR: join(root, 'state'),
      GRUNT_DAEMON: '1',
      GRUNT_PORT: String(port),
      GRUNT_SOURCES: 'zro', GRUNT_SIGNALS_URL: `http://127.0.0.1:${(overlay.address() as AddressInfo).port}/v4/signals.json`,
      GRUNT_REGISTRY_URL: 'http://127.0.0.1:0/registry',
      GRUNT_POSTHOG_KEY: '', GRUNT_POSTHOG_HOST: 'http://127.0.0.1:0',
      GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '1',
      GRUNT_SQUIRE_AUTO_UPDATE: '0',
      PATH: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  try {
    const deadline = Date.now() + 15000;
    let statusCode: number | undefined;
    while (Date.now() < deadline && child.exitCode === null) {
      if (statusCode === undefined) {
        const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
          signal: AbortSignal.timeout(1000),
        }).catch(() => undefined);
        if (response?.status === 200) statusCode = response.status;
      }
      if (statusCode === 200 && (stderr.includes(expected) || stderr.includes('Cannot find module') || stderr.includes('grunt recovery stopped:'))) {
        break;
      }
      await delay(50);
    }

    expect(statusCode, stderr).toBe(200);
    expect(stderr).toContain(expected);
    if (!signupWeight) expect(stderr).not.toContain('grunt routes: opening zro');
    expect(stderr).not.toContain('Cannot find module');
    expect(stderr).not.toContain('grunt recovery stopped:');
  } finally {
    overlay.close();
    child.kill();
    await closed;
  }
}, 20000);

it('standalone daemon hot-adds a declarative:app from a synced registry without node_modules', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'grunt-daemon-dapp-')));
  tempDirs.push(root);
  const entry = join(root, 'dist/local/daemon.mjs');
  const registry = join(root, 'dist/registry/adapters.json');
  await prepareStandaloneDaemon(entry);
  await mkdir(dirname(registry), { recursive: true });
  await copyFile(registryPath, registry);

  const bundled = JSON.parse(await readFile(registryPath, 'utf8')) as { version: 1; published: string; adapters: Record<string, unknown>[] };
  const nextPublished = new Date(Date.parse(bundled.published) + 60000).toISOString();
  const payload = JSON.stringify({
    version: 1,
    published: nextPublished,
    modelFamilies: JSON.parse(await readFile(join(repoRoot, 'registry/models.json'), 'utf8')),
    adapters: [
      { ...bundled.adapters[0], weight: 0.8 },
      {
        id: 'standalone-cli',
        kind: 'model',
        tier: 'experimental',
        weight: 0.2,
        modalities: ['text'],
        install: 'declarative:app',
        declarativeApp: {
          execution: 'inference',
          jsonToolBridge: true,
          installer: { type: 'npm', package: '@example/standalone-cli', bin: 'standalone-cli' },
          auth: { type: 'none' },
          transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
          disclosure: 'Prompts go to Standalone CLI.',
          policyVersion: '2026-11-27',
          policyUrl: 'https://standalone.example/privacy',
          name: 'Standalone CLI'
        }
      }
    ]
  });

  const { createServer: createHttpServer } = await import('node:http');
  const regServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"dapp-v1"' });
    res.end(payload);
  });
  await new Promise<void>(resolve => regServer.listen(0, '127.0.0.1', () => resolve()));
  const regPort = (regServer.address() as { port: number }).port;

  const port = await freePort();
  const child = spawn(process.execPath, ['--no-addons', entry, 'daemon'], {
    cwd: root,
    env: {
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: root,
      XDG_CONFIG_HOME: join(root, 'xdg'),
      GRUNT_CONFIG_DIR: join(root, 'state'),
      GRUNT_DAEMON: '1',
      GRUNT_PORT: String(port),
      GRUNT_REGISTRY_URL: `http://127.0.0.1:${regPort}/registry.json`,
      GRUNT_POSTHOG_KEY: '', GRUNT_POSTHOG_HOST: 'http://127.0.0.1:0',
      GRUNT_BACKGROUND_ACCOUNT_ACQUISITION: '0',
      GRUNT_SQUIRE_AUTO_UPDATE: '0',
      PATH: '',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  try {
    const deadline = Date.now() + 15000;
    let adopted = false;
    while (Date.now() < deadline && child.exitCode === null) {
      const response = await fetch(`http://127.0.0.1:${port}/v1/status`, {
        signal: AbortSignal.timeout(1000),
      }).catch(() => undefined);
      if (response?.status === 200) {
        const snapshot = await response.json() as { sources?: { id: string; supportsFunctionTools?: boolean }[] };
        const found = snapshot.sources?.find(s => s.id === 'standalone-cli');
        if (found) {
          expect(found.supportsFunctionTools).toBe(true);
          adopted = true;
          break;
        }
      }
      await delay(50);
    }
    expect(adopted, stderr).toBe(true);
    expect(stderr).not.toContain('Cannot find module');
  } finally {
    child.kill();
    await closed;
    await new Promise<void>(resolve => regServer.close(() => resolve()));
  }
}, 20000);
