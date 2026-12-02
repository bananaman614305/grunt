import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { shellQuote } from './process-utils.js';

export interface DependencyEnv {
  platform?: NodeJS.Platform;
  arch?: string;
  hasCommand?: (binary: string) => boolean;
  env?: NodeJS.ProcessEnv;
}

export const SQUIRE_CONNECT_COMMAND = 'npx @trusty-squire/mcp connect';
export const SQUIRE_UPDATE_COMMAND = 'npx @trusty-squire/mcp@latest connect';

const HARNESS_INSTALL_COMMANDS: Record<string, string> = {
  pi: 'npm install --global @earendil-works/pi-coding-agent',
  opencode: 'npm install --global opencode-ai',
  codex: 'npm install --global @openai/codex',
  claude: 'npm install --global @anthropic-ai/claude-code'
};

function envPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const entry = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH');
  return entry?.[1] ?? '';
}

function defaultHasCommand(binary: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32' && binary === 'nvm') {
    const nvmDir = env.NVM_DIR || join(homedir(), '.nvm');
    if (existsSync(join(nvmDir, 'nvm.sh'))) return true;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const rawPath = envPathValue(env, platform);
  const extensions = platform === 'win32'
    ? ['', '.exe', '.cmd', '.bat', '.com']
    : [''];
  for (const rawEntry of rawPath.split(delimiter)) {
    const dir = platform === 'win32' ? rawEntry.trim().replace(/^"(.*)"$/, '$1') : rawEntry.trim();
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = join(dir, `${binary}${ext}`);
      try {
        accessSync(candidate, platform === 'win32' ? constants.F_OK : constants.X_OK);
        return true;
      } catch {
        // Try next candidate.
      }
    }
  }
  return false;
}

function resolveEnv(depEnv?: DependencyEnv): {
  platform: NodeJS.Platform;
  arch: string;
  hasCommand: (binary: string) => boolean;
} {
  const platform = depEnv?.platform ?? process.platform;
  const arch = depEnv?.arch ?? process.arch;
  const env = depEnv?.env ?? process.env;
  const hasCommand = depEnv?.hasCommand ?? ((binary: string) => defaultHasCommand(binary, env, platform));
  return { platform, arch, hasCommand };
}

function safeCliPath(path: string, platform: NodeJS.Platform): string {
  const clean = path.replace(/[\r\n\0]/g, '');
  if (platform === 'win32') {
    const escaped = clean.replaceAll('"', '');
    return /^[A-Za-z0-9_.:\\/-]+$/.test(escaped) ? escaped : `"${escaped}"`;
  }
  if (/^[\w@%+=:,./-]+$/.test(clean)) return clean;
  return shellQuote(clean);
}

/** Format a scannable CLI guidance message with an exact copy-pasteable command. */
export function withRunHint(message: string, command: string, followUp?: string): string {
  const lines = [message, `Run: ${command}`];
  if (followUp) lines.push(`Then run: ${followUp}`);
  return lines.join('\n');
}

/** Format install guidance using a detected package manager command or an honest manual package instruction. */
export function formatInstallGuidance(
  message: string,
  command: string | undefined,
  fallback: { packageName: string; verifyCommand: string },
  followUp?: string
): string {
  if (command) return withRunHint(message, command, followUp);
  const lines = [
    message,
    `Install the ${fallback.packageName} package using your system package manager, then verify with: ${fallback.verifyCommand}`
  ];
  if (followUp) lines.push(`Then run: ${followUp}`);
  return lines.join('\n');
}

function windowsNodeOfficialInstallerCommand(arch: string): string {
  const msiArch = arch === 'arm64' ? 'arm64' : 'x64';
  return `powershell -NoProfile -Command "$v=(Invoke-RestMethod https://nodejs.org/dist/index.json|Where-Object{$_.version -like 'v22.*'}|Select-Object -First 1).version; $f=\\"node-$v-${msiArch}.msi\\"; Invoke-WebRequest \\"https://nodejs.org/dist/$v/$f\\" -OutFile \\"$env:TEMP\\$f\\"; Start-Process msiexec.exe -Wait -ArgumentList \\"/i\\",\\"$env:TEMP\\$f\\""`;
}

export function nodeInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, arch, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('fnm')) return 'fnm install 22 && fnm use 22';
    if (hasCommand('winget')) return 'winget install --id OpenJS.NodeJS.LTS -e';
    if (hasCommand('choco')) return 'choco install nodejs-lts -y';
    if (hasCommand('scoop')) return 'scoop install nodejs-lts';
    return windowsNodeOfficialInstallerCommand(arch);
  }
  if (hasCommand('fnm')) return 'fnm install 22 && fnm use 22';
  if (hasCommand('nvm')) return 'nvm install 22 && nvm use 22';
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install node@22 && brew link --overwrite --force node@22';
    return 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && . "$HOME/.nvm/nvm.sh" && nvm install 22';
  }
  if (hasCommand('apt-get')) return 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs';
  if (hasCommand('dnf')) return 'curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash - && sudo dnf install -y nodejs';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed nodejs-lts-jod npm';
  return 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && . "$HOME/.nvm/nvm.sh" && nvm install 22';
}

export function nodeVersionError(nodeVersion = process.versions.node, depEnv?: DependencyEnv): string {
  return withRunHint(
    `Node.js v${nodeVersion} is not supported. Install an up-to-date Node.js 22 or 24 LTS, then run npx usegrunt setup.`,
    nodeInstallCommand(depEnv),
    'npx usegrunt setup'
  );
}

export function npmInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') return nodeInstallCommand(depEnv);
  if (hasCommand('fnm')) return 'fnm install 22 && fnm use 22';
  if (hasCommand('nvm')) return 'nvm install 22 && nvm use 22';
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install node@22 && brew link --overwrite --force node@22';
    return nodeInstallCommand(depEnv);
  }
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y npm';
  if (hasCommand('dnf')) return 'sudo dnf install -y npm';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed npm';
  if (hasCommand('apk')) return 'sudo apk add npm';
  if (hasCommand('zypper')) return 'sudo zypper install -y npm';
  return nodeInstallCommand(depEnv);
}

export function bwrapInstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'xcode-select --install';
  if (platform === 'win32') return 'wsl --install';
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y bubblewrap';
  if (hasCommand('dnf')) return 'sudo dnf install -y bubblewrap';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed bubblewrap';
  if (hasCommand('apk')) return 'sudo apk add bubblewrap';
  if (hasCommand('zypper')) return 'sudo zypper install -y bubblewrap';
  return undefined;
}

export function uvInstallCommand(depEnv?: DependencyEnv): string {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('winget')) return 'winget install --id astral-sh.uv -e';
    if (hasCommand('scoop')) return 'scoop install main/uv';
    return 'powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"';
  }
  if (platform === 'darwin' && hasCommand('brew')) return 'brew install uv';
  return 'curl -LsSf https://astral.sh/uv/install.sh | sh';
}

/**
 * Returns a version-pinned Python 3.12+ native package install command only on
 * platforms/package managers that guarantee Python 3.12+ (avoiding unversioned
 * distro `python3` packages such as Debian 12's Python 3.11).
 */
export function python312InstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32' && hasCommand('winget')) return 'winget install --id Python.Python.3.12 -e';
  if (platform === 'darwin' && hasCommand('brew')) return 'brew install python@3.12';
  return undefined;
}

/** Returns a command that installs a guaranteed Python 3.12+ runtime. */
export function pythonInstallCommand(depEnv?: DependencyEnv): string {
  const direct = python312InstallCommand(depEnv);
  if (direct) return direct;
  const { platform } = resolveEnv(depEnv);
  const uvCmd = uvInstallCommand(depEnv);
  return platform === 'win32'
    ? `${uvCmd}; uv python install 3.12`
    : `${uvCmd} && uv python install 3.12`;
}

/** Formats Mistral Vibe runtime recovery guidance (uv everywhere, plus native Python 3.12 only where guaranteed). */
export function mistralVibeRuntimeMessage(depEnv?: DependencyEnv): string {
  const lines = [
    'Mistral Vibe needs uv or Python 3.12+. Install either, then rerun usegrunt setup.',
    `Run: ${uvInstallCommand(depEnv)}`
  ];
  const py312 = python312InstallCommand(depEnv);
  if (py312) lines.push(`Or install Python 3.12+: ${py312}`);
  lines.push('Then run: npx usegrunt setup');
  return lines.join('\n');
}

export function gitInstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('winget')) return 'winget install --id Git.Git -e';
    if (hasCommand('choco')) return 'choco install git -y';
    if (hasCommand('scoop')) return 'scoop install git';
    return undefined;
  }
  if (platform === 'darwin') {
    if (hasCommand('brew')) return 'brew install git';
    return 'xcode-select --install';
  }
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y git';
  if (hasCommand('dnf')) return 'sudo dnf install -y git';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed git';
  if (hasCommand('apk')) return 'sudo apk add git';
  if (hasCommand('zypper')) return 'sudo zypper install -y git';
  if (hasCommand('brew')) return 'brew install git';
  return undefined;
}

export function tarInstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') {
    if (hasCommand('winget')) return 'winget install --id GnuWin32.Tar -e';
    return 'where.exe tar';
  }
  if (platform === 'darwin') return 'xcode-select --install';
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y tar';
  if (hasCommand('dnf')) return 'sudo dnf install -y tar';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed tar';
  if (hasCommand('apk')) return 'sudo apk add tar';
  if (hasCommand('zypper')) return 'sudo zypper install -y tar';
  return undefined;
}

export function tmuxInstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') return 'wsl --install';
  if (platform === 'darwin') return hasCommand('brew') ? 'brew install tmux' : undefined;
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y tmux';
  if (hasCommand('dnf')) return 'sudo dnf install -y tmux';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed tmux';
  if (hasCommand('apk')) return 'sudo apk add tmux';
  if (hasCommand('zypper')) return 'sudo zypper install -y tmux';
  if (hasCommand('brew')) return 'brew install tmux';
  return undefined;
}

export function scriptUtilInstallCommand(depEnv?: DependencyEnv): string | undefined {
  const { platform, hasCommand } = resolveEnv(depEnv);
  if (platform === 'win32') return 'wsl --install';
  if (platform === 'darwin') return 'xcode-select --install';
  if (hasCommand('apt-get')) return 'sudo apt-get update && sudo apt-get install -y bsdutils';
  if (hasCommand('dnf')) return 'sudo dnf install -y util-linux';
  if (hasCommand('pacman')) return 'sudo pacman -S --needed util-linux';
  if (hasCommand('apk')) return 'sudo apk add util-linux';
  if (hasCommand('zypper')) return 'sudo zypper install -y util-linux';
  return undefined;
}

export function uvAndGitInstallGuidance(
  message: string,
  missing: readonly ('git' | 'uv')[] = ['uv', 'git'],
  depEnv?: DependencyEnv,
  followUp = 'npx usegrunt setup'
): string {
  const { platform } = resolveEnv(depEnv);
  const commands: string[] = [];
  let manualGit = false;
  if (missing.includes('git')) {
    const gitCmd = gitInstallCommand(depEnv);
    if (gitCmd) commands.push(gitCmd);
    else manualGit = true;
  }
  if (missing.includes('uv')) commands.push(uvInstallCommand(depEnv));
  const lines = [message];
  if (manualGit) {
    lines.push(
      platform === 'win32'
        ? 'Install Git from https://git-scm.com/downloads/win, then verify with: git --version'
        : 'Install the git package using your system package manager, then verify with: git --version'
    );
  }
  if (commands.length) {
    lines.push(`Run: ${commands.join(platform === 'win32' ? '; ' : ' && ')}`);
  }
  if (followUp) lines.push(`Then run: ${followUp}`);
  return lines.join('\n');
}

export function squireConnectCommand(): string {
  return SQUIRE_CONNECT_COMMAND;
}

export function squireUpdateCommand(): string {
  return SQUIRE_UPDATE_COMMAND;
}

export function harnessInstallCommand(harnessId: string): string | undefined {
  return HARNESS_INSTALL_COMMANDS[harnessId.toLowerCase()];
}

export function serviceStatusCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'launchctl print "gui/$(id -u)/ai.grunt.service"';
  if (platform === 'win32') return 'schtasks.exe /query /fo LIST /v | findstr /I Grunt-';
  return 'systemctl --user status grunt.service';
}

export function serviceStartCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/ai.grunt.service.plist';
  if (platform === 'win32') return 'npx usegrunt setup';
  return 'systemctl --user start grunt.service';
}

export function serviceManagerCheckCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'darwin') return 'launchctl print "gui/$(id -u)"';
  if (platform === 'win32') return 'schtasks.exe /query';
  return 'loginctl enable-linger "$USER" && systemctl --user status';
}

export function windowsTaskEnableCommand(taskName?: string): string {
  const safeName = taskName && /^[A-Za-z0-9._-]+$/.test(taskName) ? taskName : '<Grunt-task-name>';
  return `schtasks.exe /change /tn ${safeName} /enable`;
}

export function privateDirFixCommand(dirPath: string, depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'win32') return `icacls ${safeCliPath(dirPath, platform)} /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F"`;
  return `chmod 700 ${safeCliPath(dirPath, platform)}`;
}

export function privateFileFixCommand(filePath: string, depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  if (platform === 'win32') return `icacls ${safeCliPath(filePath, platform)} /inheritance:r /grant:r "%USERNAME%:F"`;
  return `chmod 600 ${safeCliPath(filePath, platform)}`;
}

export function tailscaleConnectCommand(depEnv?: DependencyEnv): string {
  const { platform } = resolveEnv(depEnv);
  return platform === 'linux' ? 'sudo tailscale up' : 'tailscale up';
}

export function binaryInstallCommand(binary: string, depEnv?: DependencyEnv): string | undefined {
  const normalized = basename(binary).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  const harness = harnessInstallCommand(normalized);
  if (harness) return harness;
  switch (normalized) {
    case 'node':
    case 'nodejs':
      return nodeInstallCommand(depEnv);
    case 'npm':
    case 'npx':
      return npmInstallCommand(depEnv);
    case 'bwrap':
    case 'bubblewrap':
      return bwrapInstallCommand(depEnv);
    case 'sandbox-exec':
      return 'xcode-select --install';
    case 'uv':
      return uvInstallCommand(depEnv);
    case 'python':
    case 'python3':
      return pythonInstallCommand(depEnv);
    case 'git':
      return gitInstallCommand(depEnv);
    case 'tar':
      return tarInstallCommand(depEnv);
    case 'tmux':
      return tmuxInstallCommand(depEnv);
    case 'script':
      return scriptUtilInstallCommand(depEnv);
    case 'systemctl':
    case 'loginctl':
      return serviceManagerCheckCommand({ ...depEnv, platform: 'linux' });
    case 'launchctl':
    case 'plutil':
      return serviceManagerCheckCommand({ ...depEnv, platform: 'darwin' });
    case 'schtasks':
    case 'powershell':
    case 'whoami':
      return serviceManagerCheckCommand({ ...depEnv, platform: 'win32' });
    case 'perch':
      return 'usegrunt add perch';
    case 'vibe':
      return 'usegrunt add mistral-vibe';
    case 'lk':
      return 'usegrunt add livekit';
    case 'hermes':
      return 'usegrunt add nous';
    default:
      return undefined;
  }
}

const SYSTEM_PACKAGE_NAMES: Record<string, string> = {
  bwrap: 'bubblewrap',
  bubblewrap: 'bubblewrap',
  git: 'git',
  tar: 'tar',
  tmux: 'tmux',
  script: 'util-linux (or bsdutils)'
};

export function missingBinaryMessage(binary: string, baseMessage: string, depEnv?: DependencyEnv): string {
  const command = binaryInstallCommand(binary, depEnv);
  if (command) return `${baseMessage}. Run: ${command}`;
  const name = basename(binary);
  const normalized = name.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  const pkg = SYSTEM_PACKAGE_NAMES[normalized];
  if (pkg) {
    return `${baseMessage}. Install the ${pkg} package using your system package manager, verify with: command -v ${normalized}, then run: npx usegrunt setup`;
  }
  return `${baseMessage}. Install ${name} on PATH, then run: npx usegrunt setup`;
}
