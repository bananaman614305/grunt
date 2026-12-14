import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as WindowsService from './windows-service.js';

// The callers below must hand users the recovery commands from dependency-hints. These tests drive
// each failure path and check the command reaches the error, so a caller cannot drop it silently.

const fixture = vi.hoisted(() => ({ windowsService: vi.fn() }));
vi.mock('./windows-service.js', async original => ({ ...await original<typeof WindowsService>(), windowsService: fixture.windowsService }));
vi.mock('./squire-client-path.js', async original => ({ ...await original<object>(), saveSquireClientPath: vi.fn(async () => {}) }));

import { currentPlatform, installDeclarativeApp, type SandboxBackend } from './app-sandbox.js';
import { npmInstallCommand, serviceStatusCommand, tarInstallCommand, uvInstallCommand, windowsTaskEnableCommand } from './dependency-hints.js';
import { SourceError } from './source-contract.js';
import { command, installService } from './wizard.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const execPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
const tempDirs: string[] = [];
async function makeTemp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  Object.defineProperty(process, 'platform', platform);
  Object.defineProperty(process, 'execPath', execPath);
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

// A sandbox backend whose every command exits with status 2, standing in for a failed tool inside the sandbox.
async function failingBackend(): Promise<SandboxBackend> {
  const dir = await makeTemp('grunt-hint-backend-');
  const binary = join(dir, 'bwrap');
  await writeFile(binary, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  return { kind: 'bwrap', binary };
}

async function installError(...args: Parameters<typeof installDeclarativeApp>) {
  const err = await installDeclarativeApp(...args).then(() => undefined, (caught: unknown) => caught);
  expect(err).toBeInstanceOf(SourceError);
  expect((err as SourceError).code).toBe('not_installed');
  return (err as Error).message;
}

describe.skipIf(process.platform === 'win32')('declarative app installer recovery commands', () => {
  it('gives the npm install command when no npm sits beside Node.js', async () => {
    // A Node.js path with no npm next to it, as on hosts that ship node without npm.
    const nodeDir = await makeTemp('grunt-hint-node-');
    const fakeNode = join(nodeDir, 'node');
    await writeFile(fakeNode, '', { mode: 0o755 });
    Object.defineProperty(process, 'execPath', { ...execPath, value: fakeNode });
    const message = await installError('hint-npm', { type: 'npm', package: 'hint-cli', bin: 'hint-cli' }, {
      directory: await makeTemp('grunt-hint-config-'), signal: AbortSignal.timeout(30_000), backend: await failingBackend(),
    });
    expect(message).toContain('hint-npm requires npm alongside Node.js.');
    expect(message).toContain(npmInstallCommand());
    expect(message).toContain('usegrunt add hint-npm');
  });

  it('gives the uv install command when uv is not on PATH', async () => {
    vi.stubEnv('PATH', await makeTemp('grunt-hint-empty-path-'));
    const message = await installError('hint-uv', { type: 'uv', package: 'hint-cli', bin: 'hint-cli' }, {
      directory: await makeTemp('grunt-hint-config-'), signal: AbortSignal.timeout(30_000), backend: await failingBackend(),
    });
    expect(message).toContain('hint-uv requires uv to be installed on PATH.');
    expect(message).toContain(uvInstallCommand());
    expect(message).toContain('usegrunt add hint-uv');
  });

  it.skipIf(currentPlatform() === undefined)('gives the tar install command when archive extraction fails', async () => {
    const archiveSrc = await makeTemp('grunt-hint-archive-');
    await writeFile(join(archiveSrc, 'hint-cli'), '#!/bin/sh\n', { mode: 0o755 });
    execFileSync('tar', ['-czf', join(archiveSrc, 'hint.tar.gz'), '-C', archiveSrc, 'hint-cli']);
    const archive = await readFile(join(archiveSrc, 'hint.tar.gz'));
    const message = await installError('hint-tar', {
      type: 'archive', urls: { [currentPlatform()!]: 'https://releases.hint.example/hint.tar.gz' }, bin: 'hint-cli',
    }, {
      directory: await makeTemp('grunt-hint-config-'), signal: AbortSignal.timeout(30_000), backend: await failingBackend(),
      fetcher: async () => new Response(archive, { status: 200 }),
    });
    expect(message).toContain('hint-tar archive extraction failed.');
    expect(message).toContain(`Ensure tar is installed (${tarInstallCommand()})`);
    expect(message).toContain('usegrunt add hint-tar');
  });
});

describe('wizard recovery commands', () => {
  it('gives the service status command when a service command exits with an error', async () => {
    const err = await command(process.execPath, ['-e', 'process.exit(3)']).then(() => undefined, (caught: unknown) => caught as Error);
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain(`${process.execPath} failed`);
    expect(err!.message).toContain(`Run: ${serviceStatusCommand()}`);
  });

  it('gives the task enable command when the installed Windows task is disabled', async () => {
    const directory = await makeTemp('grunt-hint-windows-');
    vi.stubEnv('GRUNT_CONFIG_DIR', directory);
    vi.stubEnv('GRUNT_PORT', '');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    // Task Scheduler state 1 is a disabled task.
    fixture.windowsService.mockResolvedValue({ identity: 'Grunt-1234abcd', node: process.execPath, state: 1, environment: undefined });
    const err = await installService(['opencode']).then(() => undefined, (caught: unknown) => caught as Error);
    expect(fixture.windowsService).toHaveBeenCalledOnce();
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain('Enable the installed Grunt task in Task Scheduler, then rerun setup.');
    expect(err!.message).toContain(windowsTaskEnableCommand('Grunt-1234abcd'));
  });
});
