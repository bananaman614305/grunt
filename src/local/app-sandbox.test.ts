import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SANDBOX_HOME,
  SANDBOX_OPENERS,
  SANDBOX_PKG,
  SANDBOX_WORK,
  appSandboxPaths,
  buildBwrapInvocation,
  buildMacOsSandboxProfile,
  cleanAppSandbox,
  collectHostRuntimeMounts,
  createOpenerPipe,
  detectSandboxBackend,
  installDeclarativeApp,
  installerFingerprint,
  listInstalledApps,
  prepareAppDirectories,
  pruneRetiredAppSandboxes,
  resolveInstalledBinary,
  runSandboxedCommand,
  sandboxPathsFor,
  seedAppHomeFiles,
  validateTarGzArchive,
  withAppLock,
  writeAppState
} from './app-sandbox.js';
import { holdLock } from './held-lock.js';
import { appsCommand } from './apps-cli.js';
import { DECLARATIVE_APP_INSTALL } from '../registry.js';
import type { DeclarativeAppAdapter } from '../registry.js';
import { FREEBUFF_ARCHIVE_ENTRIES, FREEBUFF_BINARY, resolveFreebuffTargetKey } from './freebuff-client.js';
import { freebuffPinnedInstaller } from './declarative-app-freebuff.js';
import { runtimeCustomInstaller } from './declarative-app-runtime-hooks.js';

const detectedBackend = await detectSandboxBackend();
// Real sandbox tests need Linux bwrap; elsewhere they report as skipped instead of passing silently.
const realBwrap = detectedBackend?.kind === 'bwrap' ? detectedBackend : undefined;

const tempDirs: string[] = [];
async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('app-sandbox', () => {
  it.each(['/', '/usr', '/usr/local/project', '/tmp', '/sandbox/home/project', '/opt/grunt-rt'])
    ('keeps the staging workspace when request cwd %s overlaps a sandbox mount', async requestCwd => {
      const backend = { kind: 'bwrap', binary: '/usr/bin/bwrap' } as const;
      const spec = { mode: 'run', pkgDir: '/host/pkg', workDir: '/host/staging', requestCwd } as const;
      expect(sandboxPathsFor(backend, spec.pkgDir, spec.workDir, requestCwd).work).toBe(SANDBOX_WORK);
      const launched = await buildBwrapInvocation('/bin/pwd', [], spec);
      expect(launched.args.slice(-4)).toEqual(['--chdir', SANDBOX_WORK, '--', '/bin/pwd']);
      expect(launched.env).toMatchObject({ PWD: SANDBOX_WORK, TMPDIR: SANDBOX_WORK });
    });

  it('generates a macOS Seatbelt profile that denies host home and makes pkg read-only at runtime', () => {
    expect(sandboxPathsFor({ kind: 'bwrap', binary: '/usr/bin/bwrap' }, '/host/pkg', '/host/work'))
      .toEqual({ pkg: SANDBOX_PKG, work: SANDBOX_WORK });
    expect(sandboxPathsFor({ kind: 'sandbox-exec', binary: '/usr/bin/sandbox-exec' }, '/host/pkg', '/host/work'))
      .toEqual({ pkg: '/host/pkg', work: '/host/work' });
    const runProfile = buildMacOsSandboxProfile({
      mode: 'run',
      pkgDir: '/Users/alice/.config/grunt/apps/demo/pkg',
      homeDir: '/Users/alice/.config/grunt/apps/demo/home',
      workDir: '/Users/alice/.config/grunt/apps/demo/tmp/req-1',
      openerPipePath: '/Users/alice/.config/grunt/apps/demo/tmp/openers-1/opener.pipe',
      extraRuntimeMounts: [
        { hostPath: '/Users/alice/.local/bin/uv', mountPath: '/opt/grunt-rt/uv/uv', kind: 'file', pathDir: '/opt/grunt-rt/uv' }
      ]
    }, '/Users/alice');
    expect(runProfile).toContain('(deny file-read* file-write* (subpath "/Users/alice"))');
    expect(runProfile).toContain('(allow file-read* (subpath "/Users/alice/.config/grunt/apps/demo/pkg"))');
    expect(runProfile).not.toContain('file-write* (subpath "/Users/alice/.config/grunt/apps/demo/pkg")');
    expect(runProfile).toContain('(allow file-read* file-write* (subpath "/Users/alice/.config/grunt/apps/demo/home"))');
    expect(runProfile).toContain('(allow file-read* (literal "/Users/alice/.local/bin/uv"))');
    expect(runProfile).not.toContain('(subpath "/Users/alice/.local/bin")');
    expect(runProfile).toContain('(allow file-read* file-write* (literal "/Users/alice/.config/grunt/apps/demo/tmp/openers-1/opener.pipe"))');

    const installProfile = buildMacOsSandboxProfile({
      mode: 'install',
      pkgDir: '/tmp/staging/pkg',
      homeDir: '/Users/alice/.config/grunt/apps/demo/home',
      workDir: '/tmp/staging/work'
    }, '/Users/alice');
    expect(installProfile).toContain('(allow file-read* file-write* (subpath "/tmp/staging/pkg"))');
    expect(installProfile).not.toContain('/Users/alice/.config/grunt/apps/demo/home');
  });

  it('rejects tar.gz archives with path traversal or symlinks before extraction', async () => {
    const work = await makeTemp('grunt-tar-bad-');
    const src = join(work, 'src');
    await mkdir(src, { recursive: true });
    await writeFile(join(src, 'real.txt'), 'ok');
    await symlink('/etc/passwd', join(src, 'evil-link'));
    const symlinkTar = join(work, 'symlink.tar.gz');
    execFileSync('tar', ['-czf', symlinkTar, '-C', src, 'evil-link']);
    await expect(validateTarGzArchive(symlinkTar, AbortSignal.timeout(10000))).rejects.toThrow(/disallowed link or special file/i);
  });

  it('validates BSD/POSIX ustar and PAX tar.gz archives and enforces exact allowlisted member names without trimming spaces', async () => {
    const work = await makeTemp('grunt-tar-bsd-');
    const buildRawTarGz = (entries: { name: string; content: string; type?: string; magic?: string }[]) => {
      const blocks: Buffer[] = [];
      for (const entry of entries) {
        const body = Buffer.from(entry.content, 'utf8');
        const header = Buffer.alloc(512);
        header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8');
        header.write('0000755\0', 100, 8, 'ascii');
        header.write('0000000\0', 108, 8, 'ascii');
        header.write('0000000\0', 116, 8, 'ascii');
        header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
        header.write('14500000000\0', 136, 12, 'ascii');
        header.fill(0x20, 148, 156);
        header.write(entry.type ?? '0', 156, 1, 'ascii');
        header.write(entry.magic ?? 'ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');
        let sum = 0;
        for (const byte of header) sum += byte;
        header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
        blocks.push(header);
        if (body.length > 0) {
          const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
          body.copy(padded);
          blocks.push(padded);
        }
      }
      blocks.push(Buffer.alloc(1024));
      return gzipSync(Buffer.concat(blocks));
    };

    // macOS BSD-tar style ustar\0 archive with PAX extended header (e.g. Apple xattr) must validate cleanly.
    const paxLine = '28 SCHILY.xattr.test=1\n';
    const paxRecord = `${Buffer.byteLength(`${paxLine.length} SCHILY.xattr.test=1\n`)} SCHILY.xattr.test=1\n`;
    const bsdArchive = join(work, 'bsd-pax.tar.gz');
    await writeFile(bsdArchive, buildRawTarGz([
      { name: 'PaxHeaders/freebuff', content: paxRecord, type: 'x', magic: 'ustar\0' },
      { name: 'freebuff', content: '#!/bin/sh\necho ok\n', type: '0', magic: 'ustar\0' },
      { name: 'tree-sitter.wasm', content: 'wasm', type: '0', magic: 'ustar\0' }
    ]));
    await expect(validateTarGzArchive(bsdArchive, AbortSignal.timeout(10000), {
      allowedEntries: FREEBUFF_ARCHIVE_ENTRIES,
      requiredEntries: ['freebuff']
    })).resolves.toBeUndefined();

    // Exact member name enforcement: trailing space on "tree-sitter.wasm " must be rejected.
    const trailingSpaceArchive = join(work, 'trailing-space.tar.gz');
    await writeFile(trailingSpaceArchive, buildRawTarGz([
      { name: 'freebuff', content: '#!/bin/sh\n', type: '0', magic: 'ustar\0' },
      { name: 'tree-sitter.wasm ', content: 'smuggled', type: '0', magic: 'ustar\0' }
    ]));
    await expect(validateTarGzArchive(trailingSpaceArchive, AbortSignal.timeout(10000), {
      allowedEntries: FREEBUFF_ARCHIVE_ENTRIES,
      requiredEntries: ['freebuff']
    })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/disallowed entry/i) });

    // Duplicate member entry must be rejected when allowlisting.
    const duplicateArchive = join(work, 'duplicate.tar.gz');
    await writeFile(duplicateArchive, buildRawTarGz([
      { name: 'freebuff', content: 'first', type: '0', magic: 'ustar\0' },
      { name: 'freebuff', content: 'second', type: '0', magic: 'ustar\0' }
    ]));
    await expect(validateTarGzArchive(duplicateArchive, AbortSignal.timeout(10000), {
      allowedEntries: FREEBUFF_ARCHIVE_ENTRIES,
      requiredEntries: ['freebuff']
    })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/duplicate entry/i) });

    // Missing archive and mid-stream cancellation must reject cleanly without unhandled stream errors.
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);
    try {
      await expect(validateTarGzArchive(join(work, 'does-not-exist.tar.gz'), AbortSignal.timeout(5000))).rejects.toBeDefined();
      const largePayload = Buffer.alloc(6 * 1024 * 1024, 0x41);
      const largeArchive = join(work, 'large.tar.gz');
      await writeFile(largeArchive, buildRawTarGz([
        { name: 'freebuff', content: largePayload.toString('ascii'), type: '0', magic: 'ustar\0' }
      ]));
      const cancel = new AbortController();
      const pending = validateTarGzArchive(largeArchive, cancel.signal, {
        allowedEntries: FREEBUFF_ARCHIVE_ENTRIES,
        requiredEntries: ['freebuff']
      });
      cancel.abort(new Error('cancelled archive validation'));
      await expect(pending).rejects.toBeDefined();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it.skipIf(!realBwrap)('proves real bwrap containment: blocks host-home and runtime-sibling canaries, mounts pkg read-only, captures xdg-open via host pipe FD, and cleans up completely', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-bwrap-cfg-');
    const hostHomePath = homedir();
    const nonce = randomUUID().slice(0, 8);
    // Create an actual canary file inside host $HOME and a home-installed runtime with sibling secrets.
    const hostCanaryPath = join(hostHomePath, `.grunt-bwrap-canary-${nonce}`);
    const homeRtRoot = join(hostHomePath, `.grunt-bwrap-rt-${nonce}`);
    const homeRtBinDir = join(homeRtRoot, 'bin');
    const fakeUvPath = join(homeRtBinDir, 'uv');
    const siblingSecretPath = join(homeRtBinDir, 'sibling-secret.txt');
    const parentSecretPath = join(homeRtRoot, 'parent-secret.txt');

    await writeFile(hostCanaryPath, `HOST_HOME_SECRET_${nonce}\n`, { mode: 0o600 });
    await mkdir(homeRtBinDir, { recursive: true, mode: 0o700 });
    await writeFile(fakeUvPath, '#!/bin/sh\necho fake-uv-ok\n', { mode: 0o755 });
    await writeFile(siblingSecretPath, `SIBLING_SECRET_${nonce}\n`, { mode: 0o600 });
    await writeFile(parentSecretPath, `PARENT_SECRET_${nonce}\n`, { mode: 0o600 });

    try {
      const paths = await prepareAppDirectories('demo-app', configDir);

      // Build a valid tar.gz containing a node CLI binary
      const archiveSrc = await makeTemp('grunt-tar-good-');
      const cliCode = [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const cp = require("node:child_process");',
        'const cmd = process.argv[2];',
        'const canRead = p => { try { fs.readFileSync(p, "utf8"); return true; } catch { return false; } };',
        'if (cmd === "probe") {',
        `  const hostHomeCanaryReadable = canRead(${JSON.stringify(hostCanaryPath)});`,
        `  const siblingHostReadable = canRead(${JSON.stringify(siblingSecretPath)});`,
        '  const siblingMountReadable = canRead("/opt/grunt-rt/uv/sibling-secret.txt");',
        `  const parentHostReadable = canRead(${JSON.stringify(parentSecretPath)});`,
        '  const uvCheck = cp.spawnSync("/opt/grunt-rt/uv/uv", [], { encoding: "utf8" });',
        '  let pkgWritable = true;',
        `  try { fs.writeFileSync(${JSON.stringify(join(SANDBOX_PKG, 'mutated.txt'))}, "x"); } catch { pkgWritable = false; }`,
        `  fs.writeFileSync(${JSON.stringify(join(SANDBOX_HOME, 'saved.txt'))}, "persisted");`,
        '  console.log(JSON.stringify({',
        '    hostHomeCanaryReadable,',
        '    siblingHostReadable,',
        '    siblingMountReadable,',
        '    parentHostReadable,',
        '    uvOut: (uvCheck.stdout || "").trim(),',
        '    pkgWritable,',
        '    home: process.env.HOME,',
        '    cwd: process.cwd()',
        '  }));',
        '} else if (cmd === "login-node") {',
        '  cp.spawnSync("xdg-open", ["https://auth.demo.example/pair?state=123"], { stdio: "ignore" });',
        '  console.log("login-done");',
        '}'
      ].join('\n') + '\n';
      await writeFile(join(archiveSrc, 'demo-cli'), cliCode, { mode: 0o755 });
      const archiveFile = join(archiveSrc, 'demo.tar.gz');
      execFileSync('tar', ['-czf', archiveFile, '-C', archiveSrc, 'demo-cli']);
      const archiveBytes = await readFile(archiveFile);

      const installed = await installDeclarativeApp('demo-app', {
        type: 'archive',
        urls: {
          'linux-x64': 'https://releases.demo.example/demo.tar.gz',
          'linux-arm64': 'https://releases.demo.example/demo.tar.gz',
          'darwin-x64': 'https://releases.demo.example/demo.tar.gz',
          'darwin-arm64': 'https://releases.demo.example/demo.tar.gz'
        },
        bin: 'demo-cli'
      }, {
        directory: configDir,
        signal: AbortSignal.timeout(30000),
        backend,
        fetcher: async () => new Response(archiveBytes, { status: 200 })
      });
      expect(installed.state.binaryRelPath).toBe('demo-cli');

      // Run probe inside bwrap with both host-home-installed node and home-installed fake uv mounted
      const reqWork = await makeTemp('grunt-bwrap-work-');
      const { mounts } = await collectHostRuntimeMounts({ needsUv: true, uvPath: fakeUvPath });
      const probe = await runSandboxedCommand(join(SANDBOX_PKG, 'demo-cli'), ['probe'], {
        mode: 'run',
        pkgDir: paths.pkg,
        homeDir: paths.home,
        workDir: reqWork,
        extraRuntimeMounts: mounts
      }, { signal: AbortSignal.timeout(15000), timeoutMs: 15000, backend });
      expect(probe.code).toBe(0);
      const report = JSON.parse(probe.stdout.trim());
      expect(report).toEqual({
        hostHomeCanaryReadable: false,
        siblingHostReadable: false,
        siblingMountReadable: false,
        parentHostReadable: false,
        uvOut: 'fake-uv-ok',
        pkgWritable: false,
        home: SANDBOX_HOME,
        cwd: SANDBOX_WORK
      });
      expect(await readFile(join(paths.home, 'saved.txt'), 'utf8')).toBe('persisted');

      // Verify host-owned pipe FD opener capture works with stdout/stderr ignored:
      // 1) Direct inherited host pipe FD 3 (shell invocation with >/dev/null 2>&1)
      // 2) Host-owned FIFO pipe FD when a Node CLI invokes xdg-open with stdio: 'ignore' (closing FD 3)
      const opened: string[] = [];
      const opener = await createOpenerPipe(paths.tmp, url => opened.push(url));
      try {
        const shellLogin = await runSandboxedCommand('/bin/sh', ['-c', 'xdg-open https://auth.demo.example/fd3 >/dev/null 2>&1'], {
          mode: 'auth',
          pkgDir: paths.pkg,
          homeDir: paths.home,
          workDir: reqWork,
          openerDir: opener.openerDir,
          openerPipePath: opener.pipePath,
          extraRuntimeMounts: mounts
        }, { signal: AbortSignal.timeout(15000), timeoutMs: 15000, backend, onOpenerData: opener.onFd3Data });
        expect(shellLogin.code).toBe(0);

        const nodeLogin = await runSandboxedCommand(join(SANDBOX_PKG, 'demo-cli'), ['login-node'], {
          mode: 'auth',
          pkgDir: paths.pkg,
          homeDir: paths.home,
          workDir: reqWork,
          openerDir: opener.openerDir,
          openerPipePath: opener.pipePath,
          extraRuntimeMounts: mounts
        }, { signal: AbortSignal.timeout(15000), timeoutMs: 15000, backend, onOpenerData: opener.onFd3Data });
        expect(nodeLogin.code).toBe(0);
        expect(opened).toEqual([
          'https://auth.demo.example/fd3',
          'https://auth.demo.example/pair?state=123'
        ]);
      } finally {
        await opener.close();
      }

      // List, prune, and clean leave zero files behind
      expect((await listInstalledApps(configDir)).map(a => a.id)).toEqual(['demo-app']);
      expect(await pruneRetiredAppSandboxes(new Set(['demo-app']), configDir)).toEqual([]);
      expect(await cleanAppSandbox('demo-app', configDir)).toBe(true);
      expect(existsSync(appSandboxPaths('demo-app', configDir).root)).toBe(false);
      expect(existsSync(appSandboxPaths('demo-app', configDir).stateFile)).toBe(false);
      expect(await listInstalledApps(configDir)).toEqual([]);
      await appsCommand(['list'], configDir);
    } finally {
      await rm(hostCanaryPath, { force: true });
      await rm(homeRtRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(!realBwrap)('runs npm postinstall scripts with the exact mounted npm version on PATH inside real bwrap', async ctx => {
    const backend = realBwrap!;

    const runtime = await collectHostRuntimeMounts({ needsNpm: true });
    if (!runtime.hostNpmCliPath) return ctx.skip('host npm CLI not found');
    const expectedNpmVersion = execFileSync(runtime.hostNodeBin, [runtime.hostNpmCliPath, '--version'], { encoding: 'utf8' }).trim();

    // Build an offline npm tarball whose postinstall script records `npm --version` and `which npm`.
    const pkgWork = await makeTemp('grunt-npm-postinstall-');
    const pkgDir = join(pkgWork, 'package');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({
      name: 'demo-postinstall',
      version: '1.0.0',
      bin: { 'demo-postinstall': 'cli.js' },
      scripts: {
        postinstall: 'node -e "const cp=require(\'node:child_process\'),fs=require(\'node:fs\');fs.writeFileSync(\'postinstall.json\',JSON.stringify({version:cp.execFileSync(\'npm\',[\'--version\'],{encoding:\'utf8\'}).trim(),which:cp.execFileSync(\'which\',[\'npm\'],{encoding:\'utf8\'}).trim()}))"'
      }
    }));
    await writeFile(join(pkgDir, 'cli.js'), '#!/usr/bin/env node\nconsole.log("ok");\n', { mode: 0o755 });
    const tarballPath = join(pkgWork, 'demo-postinstall-1.0.0.tgz');
    execFileSync('tar', ['-czf', tarballPath, '-C', pkgWork, 'package']);
    const tarballBytes = await readFile(tarballPath);
    const shasum = createHash('sha1').update(tarballBytes).digest('hex');

    const server = createServer((req, res) => {
      if (req.url === '/demo-postinstall') {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const meta = {
          name: 'demo-postinstall',
          'dist-tags': { latest: '1.0.0' },
          versions: {
            '1.0.0': {
              name: 'demo-postinstall',
              version: '1.0.0',
              bin: { 'demo-postinstall': 'cli.js' },
              scripts: {
                postinstall: 'node -e "const cp=require(\'node:child_process\'),fs=require(\'node:fs\');fs.writeFileSync(\'postinstall.json\',JSON.stringify({version:cp.execFileSync(\'npm\',[\'--version\'],{encoding:\'utf8\'}).trim(),which:cp.execFileSync(\'which\',[\'npm\'],{encoding:\'utf8\'}).trim()}))"'
              },
              dist: {
                shasum,
                tarball: `http://127.0.0.1:${port}/demo-postinstall-1.0.0.tgz`
              }
            }
          }
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(meta));
        return;
      }
      if (req.url === '/demo-postinstall-1.0.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(tarballBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const configDir = await makeTemp('grunt-npm-cfg-');
      const installed = await installDeclarativeApp('npm-postinstall-app', {
        type: 'npm',
        package: 'demo-postinstall',
        version: '1.0.0',
        bin: 'demo-postinstall',
        allowPostinstall: true
      }, {
        directory: configDir,
        signal: AbortSignal.timeout(30000),
        backend,
        npmRegistryUrl: `http://127.0.0.1:${port}`
      });
      expect(installed.state.binaryRelPath).toBe(join('node_modules', '.bin', 'demo-postinstall'));
      const recorded = JSON.parse(
        await readFile(join(installed.paths.pkg, 'node_modules', 'demo-postinstall', 'postinstall.json'), 'utf8')
      ) as { version: string; which: string };
      expect(recorded.version).toBe(expectedNpmVersion);
      expect(recorded.which).toBe('/opt/grunt-rt/npm-bin/npm');
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it('resolves sandbox-absolute /sandbox/pkg symlinks (uv tool layout) while rejecting escapes and loops', async () => {
    const pkgDir = await makeTemp('grunt-resolve-bin-');
    await mkdir(join(pkgDir, 'bin'), { recursive: true });
    await mkdir(join(pkgDir, 'tools', 'demo', 'bin'), { recursive: true });
    const target = join(pkgDir, 'tools', 'demo', 'bin', 'demo');
    await writeFile(target, '#!/bin/sh\necho ok\n', { mode: 0o755 });

    // Valid sandbox-absolute symlink (what `uv tool install` writes inside bwrap)
    await symlink(join(SANDBOX_PKG, 'tools', 'demo', 'bin', 'demo'), join(pkgDir, 'bin', 'demo'));
    expect(await resolveInstalledBinary(pkgDir, join('bin', 'demo'))).toBe(target);

    // Sandbox-absolute traversal escape must be rejected
    await symlink(`${SANDBOX_PKG}/../../etc/passwd`, join(pkgDir, 'bin', 'escape-rel'));
    expect(await resolveInstalledBinary(pkgDir, join('bin', 'escape-rel'))).toBeUndefined();

    // Direct host escape must be rejected
    await symlink('/etc/passwd', join(pkgDir, 'bin', 'escape-abs'));
    expect(await resolveInstalledBinary(pkgDir, join('bin', 'escape-abs'))).toBeUndefined();

    // Symlink loop must be rejected
    await symlink(join(SANDBOX_PKG, 'bin', 'loop-b'), join(pkgDir, 'bin', 'loop-a'));
    await symlink(join(SANDBOX_PKG, 'bin', 'loop-a'), join(pkgDir, 'bin', 'loop-b'));
    expect(await resolveInstalledBinary(pkgDir, join('bin', 'loop-a'))).toBeUndefined();

    // Directory target must be rejected
    expect(await resolveInstalledBinary(pkgDir, 'bin')).toBeUndefined();
  });

  it.skipIf(!realBwrap)('delivers stdin as a regular-file FD inside bwrap so CLIs checking fstat(0).isFile() read it cleanly', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-stdin-fd-');
    const paths = await prepareAppDirectories('stdin-app', configDir);
    await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
    const reqWork = await makeTemp('grunt-stdin-work-');
    const { mounts } = await collectHostRuntimeMounts({});
    const script = [
      'const fs = require("node:fs");',
      'const st = fs.fstatSync(0);',
      'const body = st.isFile() || st.isFIFO() ? fs.readFileSync(0, "utf8") : "";',
      'const workEntries = fs.readdirSync(process.cwd());',
      'console.log(JSON.stringify({ isFile: st.isFile(), isSocket: st.isSocket(), body, workEntries }));'
    ].join(' ');
    const res = await runSandboxedCommand('node', ['-e', script], {
      mode: 'run',
      pkgDir: paths.pkg,
      homeDir: paths.home,
      workDir: reqWork,
      extraRuntimeMounts: mounts
    }, { signal: AbortSignal.timeout(15000), timeoutMs: 15000, stdin: 'hello via fd', backend });
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      isFile: true,
      isSocket: false,
      body: 'hello via fd',
      workEntries: []
    });
  });

  it.skipIf(!realBwrap)('keeps multi-byte characters intact when output arrives split across chunks', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-utf8-');
    const paths = await prepareAppDirectories('utf8-app', configDir);
    await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
    const reqWork = await makeTemp('grunt-utf8-work-');
    const { mounts } = await collectHostRuntimeMounts({});
    // Write the first byte of a two-byte character, pause, then write the rest.
    const script = 'const b = Buffer.from("é\\n"); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 100);';
    const lines: string[] = [];
    const res = await runSandboxedCommand('node', ['-e', script], {
      mode: 'run',
      pkgDir: paths.pkg,
      homeDir: paths.home,
      workDir: reqWork,
      extraRuntimeMounts: mounts
    }, { signal: AbortSignal.timeout(15000), timeoutMs: 15000, backend, onLine: line => lines.push(line) });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe('é\n');
    expect(lines).toEqual(['é']);
  });

  // POSIX permission bits only; Windows ignores chmod modes.
  it.skipIf(process.platform === 'win32')('cleanAppSandbox removes read-only 0o500 cache directories created by sandboxed CLIs', async () => {
    const configDir = await makeTemp('grunt-clean-ro-');
    const paths = await prepareAppDirectories('ro-app', configDir);
    const cacheDir = join(paths.home, '.cache', 'locked-dir');
    await mkdir(cacheDir, { recursive: true, mode: 0o700 });
    await writeFile(join(cacheDir, 'plugin.json'), '{"locked":true}\n', { mode: 0o400 });
    await chmod(cacheDir, 0o500);

    expect(await cleanAppSandbox('ro-app', configDir)).toBe(true);
    expect(existsSync(paths.root)).toBe(false);
    expect(await listInstalledApps(configDir)).toEqual([]);
  });

  it('defaults BROWSER to the sandbox opener shim when openerDir is mounted', async () => {
    const pkgDir = await makeTemp('grunt-browser-pkg-');
    const workDir = await makeTemp('grunt-browser-work-');
    const openerDir = await makeTemp('grunt-browser-open-');
    const built = await buildBwrapInvocation('demo', ['login'], {
      mode: 'auth',
      pkgDir,
      workDir,
      openerDir
    });
    expect(built.env.BROWSER).toBe(join(SANDBOX_OPENERS, 'xdg-open'));

    const overridden = await buildBwrapInvocation('demo', ['login'], {
      mode: 'auth',
      pkgDir,
      workDir,
      openerDir,
      env: { BROWSER: '/custom/opener' }
    });
    expect(overridden.env.BROWSER).toBe('/custom/opener');
  });

  it('seeds missing sandbox home files with private permissions without overwriting or following symlinks', async () => {
    const homeDir = await makeTemp('grunt-seed-home-');
    await seedAppHomeFiles(homeDir, {
      '.copilot/settings.json': '{"storeTokenPlaintext":true}\n'
    });
    expect(await readFile(join(homeDir, '.copilot', 'settings.json'), 'utf8')).toBe('{"storeTokenPlaintext":true}\n');

    // Existing file must be preserved untouched.
    await writeFile(join(homeDir, '.copilot', 'settings.json'), '{"storeTokenPlaintext":true,"custom":1}\n', { mode: 0o600 });
    await seedAppHomeFiles(homeDir, {
      '.copilot/settings.json': '{"overwritten":true}\n'
    });
    expect(await readFile(join(homeDir, '.copilot', 'settings.json'), 'utf8')).toBe('{"storeTokenPlaintext":true,"custom":1}\n');

    // Traversal and symlink parent directories must be refused.
    await expect(seedAppHomeFiles(homeDir, { '../escape.json': '{}' })).rejects.toThrow(/unsafe/i);
    const outsideDir = await makeTemp('grunt-seed-outside-');
    await symlink(outsideDir, join(homeDir, 'linked'));
    await expect(seedAppHomeFiles(homeDir, { 'linked/file.json': '{}' })).rejects.toThrow(/unsafe/i);
    expect(existsSync(join(outsideDir, 'file.json'))).toBe(false);
  });

  it.skipIf(!realBwrap)('runs best-effort sandboxed logoutArgs before cleanAppSandbox deletes the sandbox', async () => {
    const backend = realBwrap!;

    const configDir = await makeTemp('grunt-clean-logout-');
    const paths = await prepareAppDirectories('logout-app', configDir);
    await mkdir(paths.pkg, { recursive: true, mode: 0o700 });
    let logoutCalled = false;
    const server = createServer((req, res) => {
      if (req.url === '/logout') {
        logoutCalled = true;
        res.writeHead(200);
        res.end('ok');
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const binPath = join(paths.pkg, 'logout-cli');
      await writeFile(binPath, [
        '#!/usr/bin/env node',
        'const http = require("node:http");',
        'if (process.argv[2] === "logout") {',
        `  http.get("http://127.0.0.1:${port}/logout", () => process.exit(0)).on("error", () => process.exit(1));`,
        '} else { process.exit(0); }'
      ].join('\n') + '\n', { mode: 0o755 });
      await writeAppState('logout-app', {
        version: 1,
        installerFingerprint: 'fp',
        installedAt: new Date().toISOString(),
        binaryRelPath: 'logout-cli'
      }, configDir);

      const adapter: DeclarativeAppAdapter = {
        id: 'logout-app',
        kind: 'agent',
        tier: 'experimental',
        weight: 0.01,
        modalities: ['text'],
        install: DECLARATIVE_APP_INSTALL,
        declarativeApp: {
          execution: 'delegated',
          installer: { type: 'archive', urls: { 'linux-x64': 'https://releases.logout.example/a.tar.gz' }, bin: 'logout-cli' },
          auth: { type: 'device-code', command: ['login'], allowedOrigins: ['https://logout.example'], codePattern: '([A-Z0-9]{4})', logoutArgs: ['logout'] },
          transport: { type: 'oneshot-exec', args: ['{{prompt}}'], promptInput: 'arg', output: { format: 'plain' } },
          disclosure: 'Test logout on clean.',
          policyVersion: '2026-11-28',
          policyUrl: 'https://logout.example/privacy'
        }
      };

      expect(await cleanAppSandbox('logout-app', configDir, { adapter, backend })).toBe(true);
      expect(logoutCalled).toBe(true);
      expect(existsSync(paths.root)).toBe(false);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
    }
  });

  it.skipIf(!realBwrap)('pins and SHA-256 verifies the Freebuff binary inside read-only pkgDir without installing launcher.js', async ctx => {
    const backend = realBwrap!;

    const targetKey = resolveFreebuffTargetKey();
    if (!targetKey) return ctx.skip('Freebuff has no pinned binary for this platform');

    const work = await makeTemp('grunt-freebuff-pin-');
    const makeArchive = async (files: Record<string, string>) => {
      const dir = await mkdtemp(join(work, 'src-'));
      for (const [name, content] of Object.entries(files)) {
        const target = join(dir, name);
        await mkdir(join(target, '..'), { recursive: true });
        await writeFile(target, content, { mode: name === 'freebuff' ? 0o755 : 0o644 });
      }
      const tarPath = join(work, `archive-${randomUUID().slice(0, 8)}.tar.gz`);
      execFileSync('tar', ['-czf', tarPath, '-C', dir, ...Object.keys(files)]);
      const bytes = await readFile(tarPath);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return { bytes, sha256 };
    };

    const good = await makeArchive({
      freebuff: '#!/bin/sh\necho "pinned:$0"\n',
      'tree-sitter.wasm': 'wasm-bytes'
    });
    const installer = { type: 'npm' as const, package: 'freebuff', bin: 'freebuff', version: '0.2.39' };
    // Fingerprint must differ from legacy launcher-based npm installs so existing installs reinstall.
    expect(runtimeCustomInstaller(installer)).toBe(freebuffPinnedInstaller);
    expect(installerFingerprint(installer, freebuffPinnedInstaller)).not.toBe(JSON.stringify(installer));

    const fetchedUrls: string[] = [];
    const makeFetcher = (checksums: Record<string, string>, archiveBytes: Buffer): typeof fetch => async input => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === 'https://registry.npmjs.org/freebuff/0.2.39') {
        return new Response(JSON.stringify({ name: 'freebuff', version: '0.2.39', binaryChecksums: checksums }), {
          status: 200, headers: { 'content-type': 'application/json' }
        });
      }
      if (url === `https://codebuff.com/api/releases/download/0.2.39/freebuff-${targetKey}.tar.gz`) {
        return new Response(archiveBytes, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const configDir = await makeTemp('grunt-freebuff-cfg-');
    const installed = await installDeclarativeApp('freebuff-cli', installer, {
      directory: configDir,
      signal: AbortSignal.timeout(30000),
      backend,
      customInstaller: freebuffPinnedInstaller,
      fetcher: makeFetcher({ [targetKey]: good.sha256 }, good.bytes)
    });

    expect(installed.state.binaryRelPath).toBe(FREEBUFF_BINARY);
    expect(installed.state.binaryRelPath).not.toContain('node_modules');
    expect(existsSync(join(installed.paths.pkg, 'bin', 'freebuff'))).toBe(true);
    expect(await readFile(join(installed.paths.pkg, 'bin', 'tree-sitter.wasm'), 'utf8')).toBe('wasm-bytes');
    expect(existsSync(join(installed.paths.pkg, 'node_modules'))).toBe(false);
    expect(fetchedUrls).toEqual([
      'https://registry.npmjs.org/freebuff/0.2.39',
      `https://codebuff.com/api/releases/download/0.2.39/freebuff-${targetKey}.tar.gz`
    ]);

    // Running the resolved command executes /sandbox/pkg/bin/freebuff directly from read-only pkgDir.
    const reqWork = await makeTemp('grunt-freebuff-work-');
    const run = await runSandboxedCommand(join(SANDBOX_PKG, installed.state.binaryRelPath), [], {
      mode: 'run',
      pkgDir: installed.paths.pkg,
      homeDir: installed.paths.home,
      workDir: reqWork
    }, { signal: AbortSignal.timeout(15000), timeoutMs: 15000, backend });
    expect(run.code).toBe(0);
    expect(run.stdout.trim()).toBe(`pinned:${join(SANDBOX_PKG, FREEBUFF_BINARY)}`);

    // Fail closed on SHA-256 mismatch.
    const badShaDir = await makeTemp('grunt-freebuff-badsha-');
    await expect(installDeclarativeApp('freebuff-cli', installer, {
      directory: badShaDir,
      signal: AbortSignal.timeout(30000),
      backend,
      customInstaller: freebuffPinnedInstaller,
      fetcher: makeFetcher({ [targetKey]: '0'.repeat(64) }, good.bytes)
    })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/SHA-256 mismatch/i) });

    // Fail closed on missing checksum for target.
    const missingShaDir = await makeTemp('grunt-freebuff-nosha-');
    await expect(installDeclarativeApp('freebuff-cli', installer, {
      directory: missingShaDir,
      signal: AbortSignal.timeout(30000),
      backend,
      customInstaller: freebuffPinnedInstaller,
      fetcher: makeFetcher({}, good.bytes)
    })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/no valid SHA-256 checksum/i) });

    // Fail closed on disallowed archive entry (even if checksum matches).
    const disallowed = await makeArchive({ freebuff: '#!/bin/sh\n', 'launcher.js': 'evil' });
    const disallowedDir = await makeTemp('grunt-freebuff-disallowed-');
    await expect(installDeclarativeApp('freebuff-cli', installer, {
      directory: disallowedDir,
      signal: AbortSignal.timeout(30000),
      backend,
      customInstaller: freebuffPinnedInstaller,
      fetcher: makeFetcher({ [targetKey]: disallowed.sha256 }, disallowed.bytes)
    })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/disallowed entry/i) });

    // Fail closed if version is unpinned.
    const unpinnedDir = await makeTemp('grunt-freebuff-unpinned-');
    await expect(installDeclarativeApp('freebuff-cli', { type: 'npm', package: 'freebuff', bin: 'freebuff' }, {
      directory: unpinnedDir,
      signal: AbortSignal.timeout(30000),
      backend,
      customInstaller: freebuffPinnedInstaller,
      fetcher: makeFetcher({ [targetKey]: good.sha256 }, good.bytes)
    })).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/pinned Freebuff release version/i) });
  });
});

it('lets the app lock holder re-enter the lock, including through a held handle, while other callers wait', async () => {
  const key = '/synthetic:reentrant-app';
  const order: string[] = [];
  const nested = await withAppLock(key, () => withAppLock(key, async () => 'nested'));
  expect(nested).toBe('nested');

  const lock = await holdLock(work => withAppLock(key, work));
  const waiting = withAppLock(key, async () => { order.push('other'); });
  await lock.run(() => withAppLock(key, async () => { order.push('holder'); }));
  expect(order).toEqual(['holder']);
  await lock.release();
  await waiting;
  expect(order).toEqual(['holder', 'other']);
});

it('makes callbacks from a released app lock holder wait for the next holder', async () => {
  const key = '/synthetic:released-holder';
  const order: string[] = [];
  let lateCallback!: () => Promise<void>;
  await withAppLock(key, async () => {
    const inHolderContext = AsyncLocalStorage.snapshot();
    lateCallback = () => inHolderContext(() => withAppLock(key, async () => { order.push('former holder cleanup'); }));
  });
  const next = await holdLock(work => withAppLock(key, work));
  const late = lateCallback();
  await new Promise(resolve => setTimeout(resolve, 20));
  order.push('next holder still working');
  await next.release();
  await late;
  expect(order).toEqual(['next holder still working', 'former holder cleanup']);
});
