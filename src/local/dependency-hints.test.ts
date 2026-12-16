import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SQUIRE_CONNECT_COMMAND,
  SQUIRE_UPDATE_COMMAND,
  binaryInstallCommand,
  bwrapInstallCommand,
  gitInstallCommand,
  harnessInstallCommand,
  missingBinaryMessage,
  mistralVibeRuntimeMessage,
  nodeInstallCommand,
  nodeVersionError,
  npmInstallCommand,
  privateDirFixCommand,
  privateFileFixCommand,
  python312InstallCommand,
  pythonInstallCommand,
  scriptUtilInstallCommand,
  serviceManagerCheckCommand,
  serviceStartCommand,
  serviceStatusCommand,
  tailscaleConnectCommand,
  tarInstallCommand,
  tmuxInstallCommand,
  uvAndGitInstallGuidance,
  uvInstallCommand,
  windowsTaskEnableCommand,
  withRunHint
} from './dependency-hints.js';
import { executable } from './multiplexer.js';
import { resolveNpmCommand } from './isolated-npm.js';
import { resolveSquirePackage } from './squire-client-path.js';
import { SQUIRE_CLIENT_TOO_OLD } from './squire-connect.js';
import { setupFailureReason } from './setup-failure.js';
import { SourceError } from './source-contract.js';
import { SourceStatus } from './source-status.js';
import { collectUiSnapshot } from './ui-data.js';
import { uiCommand, validateBindHost } from './ui-server.js';
import { observeCommand } from './observe-cli.js';
import { vaultCommand } from './vault-cli.js';
import { installMistralVibe } from './mistral-vibe-setup.js';
import { setupNous } from './nous-setup.js';
import { currentPlatform, installDeclarativeApp, requireSandboxBackend, type SandboxBackend } from './app-sandbox.js';
import { command, installService, preflight } from './wizard.js';
import type * as WindowsService from './windows-service.js';

// The caller tests below control the Windows task state and skip writing the Squire client hint.
const fixture = vi.hoisted(() => ({ windowsService: vi.fn() }));
vi.mock('./windows-service.js', async original => ({ ...await original<typeof WindowsService>(), windowsService: fixture.windowsService }));
vi.mock('./squire-client-path.js', async original => ({ ...await original<object>(), saveSquireClientPath: vi.fn(async () => {}) }));

const has = (...bins: string[]) => (name: string) => bins.includes(name);
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
// The Trusty Squire version Grunt pins in package.json; recovery commands must install exactly that build.
const PINNED_SQUIRE_VERSION = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
}).dependencies['@trusty-squire/mcp']!;

// Returns the inline ES module a Squire recovery command runs, checking the shell wrapper around it.
function squireProgram(command: string) {
  const prefix = `npx --yes --package=@trusty-squire/mcp@${PINNED_SQUIRE_VERSION} node --input-type=module -e '`;
  expect(command.startsWith(prefix), command.slice(0, prefix.length)).toBe(true);
  expect(command.endsWith("'")).toBe(true);
  const program = command.slice(prefix.length, -1);
  // A single quote would end the shell argument early.
  expect(program).not.toContain("'");
  return program;
}

// Checks that the program parses and that every Squire module and export it loads exists in the pinned package.
function expectSquireProgramMatchesPinnedPackage(program: string) {
  const dir = mkdtempSync(join(tmpdir(), 'grunt-squire-program-'));
  tempDirs.push(dir);
  const file = join(dir, 'program.mjs');
  writeFileSync(file, program);
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  const imports = [...program.matchAll(/(?:const|let)\s*\{([^{}]*)\}\s*=\s*await import\(u\(([^()]*)\)\)/g)].map(([, names, path]) => ({
    path: (JSON.parse(`[${path}]`) as string[]).join('/'),
    names: names!.split(',').map(name => name.split(':')[0]!.trim()).filter(Boolean)
  }));
  expect(imports.length).toBe([...program.matchAll(/import\(u\(/g)].length);
  // Read the exports statically. Importing Squire modules would run their native SQLite loader,
  // which rebuilds the addon in the shared workspace when the binding is missing.
  const squireDist = join(realpathSync(join(repoRoot, 'node_modules', '@trusty-squire', 'mcp')), 'dist');
  const missing = imports.flatMap(({ path, names }) => {
    const exported = moduleExports(join(squireDist, path));
    return names.filter(name => !exported.has(name)).map(name => `${path} ${name}`);
  });
  expect(imports.length).toBeGreaterThan(0);
  expect(missing).toEqual([]);
}

// Collects the names an ES module exports, following `export * from` re-exports.
function moduleExports(file: string, seen = new Set<string>()): Set<string> {
  const names = new Set<string>();
  if (seen.has(file)) return names;
  seen.add(file);
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const exported = (node: ts.Node) => ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(m => m.kind === ts.SyntaxKind.ExportKeyword);
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) names.add(element.name.text);
      } else if (statement.exportClause && ts.isNamespaceExport(statement.exportClause)) {
        names.add(statement.exportClause.name.text);
      } else if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
        for (const name of moduleExports(join(dirname(file), statement.moduleSpecifier.text), seen)) if (name !== 'default') names.add(name);
      }
    } else if (ts.isExportAssignment(statement)) {
      names.add('default');
    } else if (exported(statement)) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
        }
      } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
        names.add(statement.name.text);
      }
    }
  }
  return names;
}
const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('dependency-hints', () => {
  describe('nodeInstallCommand', () => {
    it('covers Linux package and version managers plus fallback', () => {
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has('fnm') })).toBe('fnm install 22 && fnm use 22');
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has('nvm') })).toBe('nvm install 22 && nvm use 22');
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has('apt-get') }))
        .toBe('curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs');
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has('dnf') }))
        .toBe('curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs');
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has('pacman') }))
        .toBe('sudo pacman -S --needed nodejs-lts-jod npm');
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has() }))
        .toContain('nvm-sh/nvm');
      expect(nodeInstallCommand({ platform: 'linux', hasCommand: has() }))
        .toContain('nvm install 22');
    });

    it('covers macOS brew, version managers, and fallback', () => {
      expect(nodeInstallCommand({ platform: 'darwin', hasCommand: has('fnm') })).toBe('fnm install 22 && fnm use 22');
      expect(nodeInstallCommand({ platform: 'darwin', hasCommand: has('nvm') })).toBe('nvm install 22 && nvm use 22');
      expect(nodeInstallCommand({ platform: 'darwin', hasCommand: has('brew') }))
        .toBe('brew install node@22 && brew link --overwrite --force node@22');
      expect(nodeInstallCommand({ platform: 'darwin', hasCommand: has() }))
        .toContain('nvm install 22');
    });

    it('covers Windows fnm, winget, choco, scoop, and direct no-WinGet PowerShell MSI fallback', () => {
      expect(nodeInstallCommand({ platform: 'win32', hasCommand: has('fnm') })).toBe('fnm install 22 && fnm use 22');
      expect(nodeInstallCommand({ platform: 'win32', hasCommand: has('winget') }))
        .toBe('winget install --id OpenJS.NodeJS.LTS -e');
      expect(nodeInstallCommand({ platform: 'win32', hasCommand: has('choco') }))
        .toBe('choco install nodejs-lts -y');
      expect(nodeInstallCommand({ platform: 'win32', hasCommand: has('scoop') }))
        .toBe('scoop install nodejs-lts');

      const expectedX64 = `$v=(Invoke-RestMethod https://nodejs.org/dist/index.json | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version; $f="node-$v-x64.msi"; Invoke-WebRequest "https://nodejs.org/dist/$v/$f" -OutFile "$env:TEMP\\$f"; Start-Process msiexec.exe -Wait -ArgumentList "/i \`"$env:TEMP\\$f\`""`;
      const fallbackX64 = nodeInstallCommand({ platform: 'win32', arch: 'x64', hasCommand: has() });
      expect(fallbackX64).toBe(expectedX64);
      expect(fallbackX64).not.toMatch(/^powershell\b/i);
      expect(fallbackX64).not.toContain('winget');

      // Verify Start-Process -ArgumentList preserves literal double quotes when %TEMP% contains spaces.
      const argListMatch = /-ArgumentList "((?:`"|[^"])*)"$/.exec(fallbackX64);
      expect(argListMatch).not.toBeNull();
      const expandedArgList = argListMatch![1]!
        .replaceAll('`"', '"')
        .replaceAll('$env:TEMP', 'C:\\Users\\Jane Doe\\AppData\\Local\\Temp')
        .replaceAll('$f', 'node-v22.23.5-x64.msi');
      expect(expandedArgList).toBe('/i "C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\node-v22.23.5-x64.msi"');

      const expectedArm64 = `$v=(Invoke-RestMethod https://nodejs.org/dist/index.json | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version; $f="node-$v-arm64.msi"; Invoke-WebRequest "https://nodejs.org/dist/$v/$f" -OutFile "$env:TEMP\\$f"; Start-Process msiexec.exe -Wait -ArgumentList "/i \`"$env:TEMP\\$f\`""`;
      expect(nodeInstallCommand({ platform: 'win32', arch: 'arm64', hasCommand: has() })).toBe(expectedArm64);
    });
  });

  it('formats nodeVersionError with detected version, install command, and setup follow-up', () => {
    const message = nodeVersionError('20.19.0', { platform: 'linux', hasCommand: has('apt-get') });
    expect(message).toContain('Node.js v20.19.0 is not supported.');
    expect(message).toContain('Install an up-to-date Node.js 22 or 24 LTS, then run npx usegrunt setup.');
    expect(message).toContain('Run: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs');
    expect(message).toContain('Then run: npx usegrunt setup');
  });

  it('covers npm, bwrap, uv, python 3.12+, git, tar, tmux, and script install commands per platform without bogus fallbacks', () => {
    expect(npmInstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBe('sudo apt-get update && sudo apt-get install -y npm');
    expect(npmInstallCommand({ platform: 'linux', hasCommand: has('dnf') })).toBe('sudo dnf install -y npm');
    expect(npmInstallCommand({ platform: 'linux', hasCommand: has('pacman') })).toBe('sudo pacman -S --needed npm');
    expect(npmInstallCommand({ platform: 'darwin', hasCommand: has('brew') })).toContain('brew install node@22');
    expect(npmInstallCommand({ platform: 'win32', hasCommand: has('winget') })).toBe('winget install --id OpenJS.NodeJS.LTS -e');
    expect(npmInstallCommand({ platform: 'win32', hasCommand: has() })).not.toContain('winget');
    expect(npmInstallCommand({ platform: 'win32', hasCommand: has() })).not.toMatch(/^powershell\b/i);
    expect(npmInstallCommand({ platform: 'win32', hasCommand: has() })).toContain('https://nodejs.org/dist/index.json');

    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBe('sudo apt-get update && sudo apt-get install -y bubblewrap');
    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('dnf') })).toBe('sudo dnf install -y bubblewrap');
    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('pacman') })).toBe('sudo pacman -S --needed bubblewrap');
    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('apk') })).toBe('sudo apk add bubblewrap');
    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('zypper') })).toBe('sudo zypper install -y bubblewrap');
    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('xbps-install') })).toBe('sudo xbps-install -Sy bubblewrap');
    expect(bwrapInstallCommand({ platform: 'linux', hasCommand: has('nix-env') })).toBe('nix-env -iA nixpkgs.bubblewrap');

    expect(uvInstallCommand({ platform: 'linux', hasCommand: has() })).toBe('curl -LsSf https://astral.sh/uv/install.sh | sh');
    expect(uvInstallCommand({ platform: 'darwin', hasCommand: has('brew') })).toBe('brew install uv');
    expect(uvInstallCommand({ platform: 'darwin', hasCommand: has() })).toBe('curl -LsSf https://astral.sh/uv/install.sh | sh');
    expect(uvInstallCommand({ platform: 'win32', hasCommand: has('winget') })).toBe('winget install --id astral-sh.uv -e');
    expect(uvInstallCommand({ platform: 'win32', hasCommand: has() })).toContain('astral.sh/uv/install.ps1');

    // Never suggest unversioned distro python3 (e.g. Debian 12 ships Python 3.11) or shadow macOS python3 without PATH update.
    expect(python312InstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBeUndefined();
    expect(python312InstallCommand({ platform: 'linux', hasCommand: has('dnf') })).toBeUndefined();
    expect(python312InstallCommand({ platform: 'linux', hasCommand: has('pacman') })).toBeUndefined();
    expect(python312InstallCommand({ platform: 'darwin', hasCommand: has('brew') }))
      .toBe('brew install python@3.12 && export PATH="$(brew --prefix python@3.12)/libexec/bin:$PATH" && python3 --version');
    expect(python312InstallCommand({ platform: 'win32', hasCommand: has('winget') })).toBe('winget install --id Python.Python.3.12 -e');
    expect(python312InstallCommand({ platform: 'win32', hasCommand: has() })).toBeUndefined();

    expect(pythonInstallCommand({ platform: 'linux', hasCommand: has('apt-get') }))
      .toBe('curl -LsSf https://astral.sh/uv/install.sh | sh && uv python install 3.12');
    expect(pythonInstallCommand({ platform: 'darwin', hasCommand: has('brew') }))
      .toBe('brew install python@3.12 && export PATH="$(brew --prefix python@3.12)/libexec/bin:$PATH" && python3 --version');
    expect(pythonInstallCommand({ platform: 'win32', hasCommand: has('winget') })).toBe('winget install --id Python.Python.3.12 -e');
    expect(pythonInstallCommand({ platform: 'win32', hasCommand: has() }))
      .toContain('uv python install 3.12');

    const debianVibe = mistralVibeRuntimeMessage({ platform: 'linux', hasCommand: has('apt-get') });
    expect(debianVibe).toContain('Run: curl -LsSf https://astral.sh/uv/install.sh | sh');
    expect(debianVibe).not.toContain('apt-get');
    expect(debianVibe).not.toContain('Or install Python 3.12+');

    const macBrewVibe = mistralVibeRuntimeMessage({ platform: 'darwin', hasCommand: has('brew') });
    expect(macBrewVibe).toContain('Run: brew install uv');
    expect(macBrewVibe).toContain('Or install Python 3.12+: brew install python@3.12 && export PATH="$(brew --prefix python@3.12)/libexec/bin:$PATH" && python3 --version');

    expect(gitInstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBe('sudo apt-get update && sudo apt-get install -y git');
    expect(gitInstallCommand({ platform: 'darwin', hasCommand: has('brew') })).toBe('brew install git');
    expect(gitInstallCommand({ platform: 'darwin', hasCommand: has() })).toBe('xcode-select --install');
    expect(gitInstallCommand({ platform: 'win32', hasCommand: has('winget') })).toBe('winget install --id Git.Git -e');
    expect(gitInstallCommand({ platform: 'win32', hasCommand: has() })).toBe("Start-Process 'https://git-scm.com/downloads/win'");

    expect(tarInstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBe('sudo apt-get update && sudo apt-get install -y tar');
    expect(tarInstallCommand({ platform: 'linux', hasCommand: has('dnf') })).toBe('sudo dnf install -y tar');
    expect(tarInstallCommand({ platform: 'darwin', hasCommand: has() })).toBe('xcode-select --install');
    expect(tarInstallCommand({ platform: 'win32', hasCommand: has('winget') })).toBe('winget install --id GnuWin32.Tar -e');

    expect(tmuxInstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBe('sudo apt-get update && sudo apt-get install -y tmux');
    expect(tmuxInstallCommand({ platform: 'darwin', hasCommand: has('brew') })).toBe('brew install tmux');
    const macNoBrewTmux = tmuxInstallCommand({ platform: 'darwin', hasCommand: has() });
    expect(macNoBrewTmux).toBe('/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" && eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)" && brew install tmux');
    expect(macNoBrewTmux).toContain('eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)" && brew install tmux');

    expect(scriptUtilInstallCommand({ platform: 'linux', hasCommand: has('apt-get') })).toBe('sudo apt-get update && sudo apt-get install -y bsdutils');
    expect(scriptUtilInstallCommand({ platform: 'linux', hasCommand: has('dnf') })).toBe('sudo dnf install -y util-linux');
    expect(scriptUtilInstallCommand({ platform: 'darwin', hasCommand: has() })).toBe('xcode-select --install');

    // No-manager Linux fallbacks never blindly execute apt-get; they inspect /etc/os-release and print the distro's installer.
    for (const cmd of [
      bwrapInstallCommand({ platform: 'linux', hasCommand: has() }),
      gitInstallCommand({ platform: 'linux', hasCommand: has() }),
      tarInstallCommand({ platform: 'linux', hasCommand: has() }),
      tmuxInstallCommand({ platform: 'linux', hasCommand: has() }),
      scriptUtilInstallCommand({ platform: 'linux', hasCommand: has() })
    ]) {
      expect(cmd).toContain('/etc/os-release');
      expect(cmd).not.toMatch(/^sudo apt-get\b/);
    }

    if (process.platform === 'linux') {
      const bwrapLookup = bwrapInstallCommand({ platform: 'linux', hasCommand: has() });
      const liveOut = execFileSync('/bin/sh', ['-c', bwrapLookup], { env: { PATH: '' }, encoding: 'utf8' });
      expect(liveOut).toContain('OS: ');
      expect(liveOut).toContain('bubblewrap');

      // Exercise the exact POSIX case branches across multiple distros with empty PATH.
      const scriptLookup = scriptUtilInstallCommand({ platform: 'linux', hasCommand: has() });
      const branchOnly = scriptLookup.replace('. /etc/os-release 2>/dev/null; ', '');
      const fedoraOut = execFileSync('/bin/sh', ['-c', `ID=fedora; PRETTY_NAME="Fedora 41"; ${branchOnly}`], { env: { PATH: '' }, encoding: 'utf8' });
      expect(fedoraOut).toContain('Run: sudo dnf install -y util-linux');
      const debianOut = execFileSync('/bin/sh', ['-c', `ID=debian; PRETTY_NAME="Debian 12"; ${branchOnly}`], { env: { PATH: '' }, encoding: 'utf8' });
      expect(debianOut).toContain('Run: sudo apt-get update && sudo apt-get install -y bsdutils');
      const archOut = execFileSync('/bin/sh', ['-c', `ID=arch; PRETTY_NAME="Arch Linux"; ${branchOnly}`], { env: { PATH: '' }, encoding: 'utf8' });
      expect(archOut).toContain('Run: sudo pacman -S --needed util-linux');
    }

    expect(uvAndGitInstallGuidance('Install uv and Git.', ['git', 'uv'], { platform: 'linux', hasCommand: has('apt-get') }))
      .toContain('Run: sudo apt-get update && sudo apt-get install -y git && curl -LsSf https://astral.sh/uv/install.sh | sh');
    const noMgrNous = uvAndGitInstallGuidance('Install uv and Git.', ['git', 'uv'], { platform: 'linux', hasCommand: has() });
    expect(noMgrNous).toContain('Run (Git): . /etc/os-release');
    expect(noMgrNous).toContain('Run (uv): curl -LsSf https://astral.sh/uv/install.sh | sh');
  });

  it('provides verified Trusty Squire, harness, binary, and system recovery commands', () => {
    expect(squireProgram(SQUIRE_CONNECT_COMMAND)).toContain('--profile-name=grunt');
    squireProgram(SQUIRE_UPDATE_COMMAND);

    expect(harnessInstallCommand('pi')).toBe('npm install --global @earendil-works/pi-coding-agent');
    expect(harnessInstallCommand('opencode')).toBe('npm install --global opencode-ai');
    expect(harnessInstallCommand('codex')).toBe('npm install --global @openai/codex');
    expect(harnessInstallCommand('claude')).toBe('npm install --global @anthropic-ai/claude-code');

    expect(binaryInstallCommand('opencode', { platform: 'linux', hasCommand: has() })).toBe('npm install --global opencode-ai');
    expect(binaryInstallCommand('/usr/bin/bwrap', { platform: 'linux', hasCommand: has('dnf') })).toBe('sudo dnf install -y bubblewrap');
    expect(binaryInstallCommand('schtasks.exe', { platform: 'win32', hasCommand: has() })).toBe('schtasks.exe /query');
    expect(missingBinaryMessage('uv', 'uv is not installed or executable on PATH', { platform: 'linux', hasCommand: has() }))
      .toBe('uv is not installed or executable on PATH. Run: curl -LsSf https://astral.sh/uv/install.sh | sh');
    expect(missingBinaryMessage('custom-cli', 'Could not run custom-cli', { platform: 'linux', hasCommand: has() }))
      .toContain('npx usegrunt setup');

    expect(serviceStatusCommand({ platform: 'linux' })).toBe('systemctl --user status grunt.service');
    expect(serviceStatusCommand({ platform: 'darwin' })).toBe('launchctl print "gui/$(id -u)/ai.grunt.service"');
    expect(serviceStatusCommand({ platform: 'win32' })).toContain('schtasks.exe /query');

    expect(serviceStartCommand({ platform: 'linux' })).toBe('systemctl --user start grunt.service');
    expect(serviceStartCommand({ platform: 'darwin' })).toContain('launchctl bootstrap');
    expect(serviceManagerCheckCommand({ platform: 'linux' })).toBe('loginctl enable-linger "$USER" && systemctl --user status');
    expect(windowsTaskEnableCommand('Grunt-1234abcd')).toBe('schtasks.exe /change /tn Grunt-1234abcd /enable');
    expect(windowsTaskEnableCommand('bad; rm -rf /')).toBe('schtasks.exe /change /tn <Grunt-task-name> /enable');

    expect(privateDirFixCommand('/home/user/.config/grunt', { platform: 'linux' })).toBe('chmod 700 /home/user/.config/grunt');
    expect(privateDirFixCommand('/home/user/my dir', { platform: 'linux' })).toBe("chmod 700 '/home/user/my dir'");
    expect(privateFileFixCommand('/home/user/.config/grunt/grunt.service', { platform: 'linux' }))
      .toBe('chmod 600 /home/user/.config/grunt/grunt.service');
    expect(privateDirFixCommand('C:\\Users\\me\\.grunt', { platform: 'win32' })).toContain('icacls');

    expect(tailscaleConnectCommand({ platform: 'linux' })).toBe('sudo tailscale up');
    expect(tailscaleConnectCommand({ platform: 'darwin' })).toBe('tailscale up');

    expect(withRunHint('Something failed.', 'usegrunt status', 'usegrunt setup'))
      .toBe('Something failed.\nRun: usegrunt status\nThen run: usegrunt setup');
  });

  describe('dependency and CLI error paths', () => {
    it('includes runnable install commands for missing PATH binaries and preserves SourceError(not_installed)', async () => {
      vi.stubEnv('PATH', '');
      for (const [bin, expected] of [
        ['opencode', 'npm install --global opencode-ai'],
        ['pi', 'npm install --global @earendil-works/pi-coding-agent'],
        ['codex', 'npm install --global @openai/codex'],
        ['claude', 'npm install --global @anthropic-ai/claude-code'],
        ['uv', 'astral.sh/uv'],
        ['git', 'git'],
        ['tmux', 'tmux']
      ] as const) {
        const err = await executable(bin).then(() => undefined, e => e);
        expect(err).toBeInstanceOf(SourceError);
        expect((err as SourceError).code).toBe('not_installed');
        expect((err as Error).message).toContain(expected);
        expect(setupFailureReason(err)).toBe('required software unavailable');
      }
    });

    it('includes runnable install command on wizard command() spawn errors and preserves CLI unavailable classification', async () => {
      vi.stubEnv('PATH', '');
      const err = await command('opencode', ['--version']).then(() => undefined, e => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain('Could not run opencode');
      expect(err!.message).toContain('npm install --global opencode-ai');
      expect(setupFailureReason(err)).toBe('CLI unavailable');
    });

    it('prints verified Trusty Squire connect/update commands and preserves Squire unavailable classification', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'grunt-dep-squire-'));
      tempDirs.push(dir);
      const err = await resolveSquirePackage(dir, { packagedDir: null, bundled: true, autoUpdate: false })
        .then(() => undefined, e => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain('Connect Trusty Squire separately');
      expect(err!.message).toContain(SQUIRE_CONNECT_COMMAND);
      expect(setupFailureReason(err)).toBe('Squire unavailable');

      expect(SQUIRE_CLIENT_TOO_OLD).toContain(SQUIRE_UPDATE_COMMAND);
      expect(setupFailureReason(new Error(SQUIRE_CLIENT_TOO_OLD))).toBe('Squire unavailable');
      expect(setupFailureReason(new Error(
        `Running Trusty Squire broker does not support TRUSTY_SQUIRE_PROFILE=grunt; upgrade and restart the broker service. Run: ${SQUIRE_UPDATE_COMMAND}`
      ))).toBe('Squire unavailable');
      expect(setupFailureReason(new Error('EACCES: permission denied, open /etc/grunt'))).toBe('configuration write blocked');
      expect(setupFailureReason(new Error('EROFS: read-only file system'))).toBe('configuration write blocked');
      // Contract: both commands run a valid module against the pinned package and load only modules and
      // exports that package provides. squire-connection.test.ts runs the update program against live brokers.
      for (const command of [SQUIRE_CONNECT_COMMAND, SQUIRE_UPDATE_COMMAND]) {
        const program = squireProgram(command);
        expectSquireProgramMatchesPinnedPackage(program);
        expect(program).toContain('process.env.TRUSTY_SQUIRE_AGENT_IDENTITY = "grunt";');
      }
      expect(SQUIRE_CONNECT_COMMAND).not.toContain('\\');
      expect(SQUIRE_UPDATE_COMMAND).not.toContain('\\');
      expect(SQUIRE_CONNECT_COMMAND).not.toMatch(/[A-Za-z0-9_+/-]{32,}={0,2}/);
      expect(SQUIRE_UPDATE_COMMAND).not.toMatch(/[A-Za-z0-9_+/-]{32,}={0,2}/);

      const winNpmErr = await resolveNpmCommand(['--version'], { platform: 'win32', execPath: 'C:\\nonexistent\\node.exe', env: {} })
        .then(() => undefined, e => e as Error);
      expect(winNpmErr).toBeInstanceOf(Error);
      expect(winNpmErr!.message).not.toContain('winget');
      expect(winNpmErr!.message).toContain('https://nodejs.org/dist/index.json');
      expect(winNpmErr!.message).toContain('msiexec.exe');
    });

    it('prints uv/Python and uv/Git install commands in Mistral Vibe, Nous, and declarative app installers', async () => {
      vi.stubEnv('PATH', '');
      const dir = await mkdtemp(join(tmpdir(), 'grunt-dep-runtimes-'));
      tempDirs.push(dir);

      const vibeErr = await installMistralVibe(dir).then(() => undefined, e => e as Error);
      expect(vibeErr).toBeInstanceOf(Error);
      expect(vibeErr!.message).toContain('Mistral Vibe needs uv or Python 3.12+');
      expect(vibeErr!.message).toContain('astral.sh/uv');
      expect(setupFailureReason(vibeErr)).toBe('requires uv or a newer Python');

      // Use an empty Grunt-managed install even on machines with Hermes installed globally.
      await mkdir(join(dir, 'nous-client'));
      const nousErr = await setupNous({
        directory: dir,
        notify: () => {}
      }).then(() => undefined, e => e as Error);
      expect(nousErr).toBeInstanceOf(Error);
      expect(nousErr!.message).toContain('Install uv and Git');
      expect(nousErr!.message).toContain('astral.sh/uv');
      expect(nousErr!.message).toContain('git');

      const uvAppErr = await installDeclarativeApp('demo-app', {
        type: 'uv',
        package: 'demo-cli',
        bin: 'demo-cli'
      }, {
        directory: dir,
        signal: new AbortController().signal,
        backend: { kind: 'bwrap', binary: '/usr/bin/bwrap' }
      }).then(() => undefined, e => e as SourceError);
      expect(uvAppErr).toBeInstanceOf(SourceError);
      expect(uvAppErr!.code).toBe('not_installed');
      expect(uvAppErr!.message).toContain('Run:');
      expect(uvAppErr!.message).toContain('astral.sh/uv');
    });

    it('provides concrete next commands across UI, observe, vault, status, and ui-data error states', async () => {
      expect(() => validateBindHost('0.0.0.0')).toThrow('usegrunt ui --bind 127.0.0.1');
      expect(() => validateBindHost('not-an-ip')).toThrow('usegrunt ui --bind 127.0.0.1');
      expect(() => validateBindHost('::1')).toThrow('usegrunt ui --bind 127.0.0.1');
      expect(() => validateBindHost('8.8.8.8')).toThrow('usegrunt ui --bind 127.0.0.1');

      await expect(uiCommand(['--tailscale'], { interfaces: () => ({}), platform: 'linux' }))
        .rejects.toThrow('sudo tailscale up');
      await expect(uiCommand(['--tailscale'], { interfaces: () => ({}), platform: 'darwin' }))
        .rejects.toThrow('tailscale up');

      await expect(observeCommand(['--port', '8788'], {
        fetcher: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch
      })).rejects.toThrow('usegrunt setup');
      await expect(observeCommand(['--port', '8788'], {
        fetcher: vi.fn(async () => new Response('', { status: 503 })) as unknown as typeof fetch
      })).rejects.toThrow('usegrunt status');

      await expect(vaultCommand(['set', 'unknown-provider'])).rejects.toThrow('usegrunt vault --help');
      await expect(vaultCommand(['set', 'beatapi'], { readSecret: async () => '' })).rejects.toThrow('usegrunt vault set beatapi');
      await expect(vaultCommand(['export', 'beatapi'], {
        squire: {
          credentials: { list: async () => [] },
          materializeDirectVaultGrant: vi.fn()
        }
      })).rejects.toThrow('usegrunt add beatapi');

      const status = new SourceStatus(['zro']);
      status.setSetupFailure('zro', 'Squire unavailable');
      expect(status.routeProblem('zro')).toContain('npx usegrunt setup');
      status.setSetupFailure('zro', 'required software unavailable');
      expect(status.routeProblem('zro')).toContain('usegrunt add zro');

      const offlineSnap = await collectUiSnapshot({
        daemonPort: 8788,
        window: '24h',
        fetcher: vi.fn(async () => { throw new Error('connect ECONNREFUSED'); }) as unknown as typeof fetch
      });
      expect(offlineSnap.daemonReachable).toBe(false);
      expect(offlineSnap.poolReason).toContain('usegrunt setup');

      const notInstalledSnap = await collectUiSnapshot({
        daemonPort: 8788,
        window: '24h',
        fetcher: vi.fn(async (input: string | URL | Request) => {
          const url = String(input);
          if (url.endsWith('/v1/status')) {
            return new Response(JSON.stringify({
              version: 1,
              updatedAt: Date.now(),
              activeRequests: 0,
              sources: [{ id: 'demo-app', state: 'error', active: 0, errorCode: 'not_installed', detail: 'missing bwrap' }]
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response('', { status: 404 });
        }) as unknown as typeof fetch
      });
      expect(notInstalledSnap.routes[0]?.actionCommand).toBe('usegrunt add demo-app');
    });

    it('audits src/local/ so no deprecated Trusty Squire subcommands exist and dependency checks surface actionable commands', async () => {
      const localDir = dirname(fileURLToPath(import.meta.url));
      const files = (await readdir(localDir)).filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'));
      for (const file of files) {
        const content = await readFile(join(localDir, file), 'utf8');
        expect(content, `${file} must not suggest removed @trusty-squire/mcp install/login subcommands`)
          .not.toMatch(/npx\s+@trusty-squire\/mcp(?:@latest)?\s+(?:install|login)\b/);
      }
    });

    it.skipIf(process.platform !== 'linux')('tells a Linux user without bubblewrap how to install it', async () => {
      vi.stubEnv('PATH', '');
      const err = await requireSandboxBackend().then(() => undefined, e => e as SourceError);
      expect(err).toBeInstanceOf(SourceError);
      expect(err!.code).toBe('not_installed');
      expect(err!.message).toContain(`Run: ${bwrapInstallCommand()}`);
      expect(setupFailureReason(err)).toBe('required software unavailable');
    });

    it('tells setup how to check the service manager, or how to install a supported Node.js', async () => {
      const linux = { platform: 'linux' as const, hasCommand: has() };
      const run = vi.fn(async () => { throw new Error('no user service manager'); });
      const err = await preflight(run, linux).then(() => undefined, e => e as Error);
      expect(err).toBeInstanceOf(Error);
      // preflight checks the running Node.js version before it probes the service manager.
      if (run.mock.calls.length) expect(err!.message).toContain(`Run: ${serviceManagerCheckCommand(linux)}`);
      else expect(err!.message).toBe(nodeVersionError(process.versions.node, linux));
    });
  });
});

// The callers below must hand users the recovery commands from dependency-hints. These tests drive
// each failure path and check the command reaches the error, so a caller cannot drop it silently.
describe('dependency hint callers', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const execPath = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    Object.defineProperty(process, 'execPath', execPath);
    fixture.windowsService.mockReset();
  });
  async function makeTemp(prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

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
});
