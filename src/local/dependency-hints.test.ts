import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  squireConnectCommand,
  squireUpdateCommand,
  tailscaleConnectCommand,
  tarInstallCommand,
  tmuxInstallCommand,
  uvAndGitInstallGuidance,
  uvInstallCommand,
  windowsTaskEnableCommand,
  withRunHint
} from './dependency-hints.js';
import { executable } from './multiplexer.js';
import { resolveNpmCommand, resolveSquirePackage } from './squire-client-path.js';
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
import { installDeclarativeApp } from './app-sandbox.js';
import { command } from './wizard.js';

const has = (...bins: string[]) => (name: string) => bins.includes(name);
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
    expect(squireConnectCommand()).toBe(SQUIRE_CONNECT_COMMAND);
    expect(squireConnectCommand()).toContain('@trusty-squire/mcp@1.4.1-rc.9');
    expect(squireConnectCommand()).toContain('--profile-name=grunt');
    expect(squireConnectCommand()).toContain('AGENTS');
    expect(squireUpdateCommand()).toBe(SQUIRE_UPDATE_COMMAND);
    expect(squireUpdateCommand()).toContain('@trusty-squire/mcp@1.4.1-rc.9');
    expect(squireUpdateCommand()).toContain('installBrokerService');
    expect(squireUpdateCommand()).toContain('isRelayProfileAck');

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
      expect(SQUIRE_CONNECT_COMMAND).toContain('@trusty-squire/mcp@1.4.1-rc.9');
      expect(SQUIRE_CONNECT_COMMAND).toContain('--profile-name=grunt');
      expect(SQUIRE_CONNECT_COMMAND).toContain('AGENTS');
      expect(SQUIRE_CONNECT_COMMAND).toContain('SKIP_VERSION_CHECK');
      expect(SQUIRE_UPDATE_COMMAND).toContain('installBrokerService');
      expect(SQUIRE_UPDATE_COMMAND).toContain('BrokerClient.connect');
      expect(SQUIRE_UPDATE_COMMAND).toContain('isRelayProfileAck');
      expect(SQUIRE_UPDATE_COMMAND).toContain('SKIP_VERSION_CHECK');
      expect(SQUIRE_UPDATE_COMMAND).toContain('readBrokerUnitMarkerSync(CHROME_PROFILE_DIR).kind === "absent"');
      expect(SQUIRE_UPDATE_COMMAND).toContain('/trusty-squire-broker');
      expect(SQUIRE_UPDATE_COMMAND).toContain('parseSquireBrokerArgv');
      expect(SQUIRE_UPDATE_COMMAND).toContain('versionFromBrokerEntry');
      expect(SQUIRE_UPDATE_COMMAND).toContain('processBirthIdentityState');
      expect(SQUIRE_UPDATE_COMMAND).toContain('lsof is unavailable');
      expect(SQUIRE_UPDATE_COMMAND).toContain('/proc/net/unix');
      expect(SQUIRE_UPDATE_COMMAND).toContain('launchctl');
      expect(SQUIRE_UPDATE_COMMAND).not.toContain('if (process.platform !== "linux") return true;');
      expect(SQUIRE_UPDATE_COMMAND).not.toContain('b.version === null');
      expect(SQUIRE_UPDATE_COMMAND).toContain('readBrokerAccountBinding(resolveNamedProfileDir(p))');
      expect(SQUIRE_UPDATE_COMMAND).not.toContain('!b.profileDir');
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
      expect(status.routeProblem('zro')).toContain(SQUIRE_CONNECT_COMMAND);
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

      const appSandboxSrc = await readFile(join(localDir, 'app-sandbox.ts'), 'utf8');
      expect(appSandboxSrc).toContain('bwrapInstallCommand(');
      expect(appSandboxSrc).toContain('npmInstallCommand(');
      expect(appSandboxSrc).toContain('uvInstallCommand(');
      expect(appSandboxSrc).toContain('tarInstallCommand(');

      const wizardSrc = await readFile(join(localDir, 'wizard.ts'), 'utf8');
      expect(wizardSrc).toContain('nodeVersionError(');
      expect(wizardSrc).toContain('serviceManagerCheckCommand(');
      expect(wizardSrc).toContain('serviceStatusCommand(');
      expect(wizardSrc).toContain('windowsTaskEnableCommand(');
    });
  });
});
