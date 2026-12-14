import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeclarativeAppAdapter, DeclarativeAppInstaller } from '../registry.js';
import { fetchPublicHttpsBytes, runSandboxedCommand, validateTarGzArchive } from './app-sandbox.js';
import type { CustomAppInstallContext, CustomAppInstaller, SandboxMountSpec } from './app-sandbox.js';
import { MODAL_LINE_END, MODAL_LINE_START, OPTIONAL_STATUS_START, WRAPPED_GAP } from './declarative-app-hook.js';
import type { ProviderPtyTurnContext, ProviderRuntimeHook, PtyScreenPatterns } from './declarative-app-hook.js';
import { tarInstallCommand } from './dependency-hints.js';
import {
  FREEBUFF_ARCHIVE_ENTRIES,
  FREEBUFF_BINARY,
  FREEBUFF_CLIENT_VERSION,
  FREEBUFF_NPM_REGISTRY_ORIGIN,
  FREEBUFF_RELEASE_DOWNLOAD_ORIGIN,
  extractFreebuffChecksum,
  isStrictFreebuffReleaseVersion,
  prepareFreebuffClient,
  resolveFreebuffTargetKey,
  withFreebuffBridge
} from './freebuff-client.js';
import { PromptPolicyRefusal } from './provider-error.js';
import { SourceError } from './source-contract.js';
import type { ModelRequest } from './source-contract.js';

const FREEBUFF_CLI_REFUSAL = 'free mode is only available through the freebuff cli';
const FREEBUFF_CLI_REFUSAL_RE = new RegExp(`\\b${FREEBUFF_CLI_REFUSAL}\\b`, 'i');

export function hasFreebuffCliRefusal(text: string): boolean {
  return FREEBUFF_CLI_REFUSAL_RE.test(text);
}

const COMPOSER_HINT = String.raw`(?:enter a coding task(?: or \/ for commands)?|add to the current task(?: \(\/ for commands\))?|ctrl-c to cancel queued messages)`;

// What the Freebuff (Codebuff) TUI draws: its composer, its login modal, its expired-key banner and its own refusal
// banner. The generic live-screen classifier uses these to tell Freebuff's status screens from assistant output.
export const FREEBUFF_SCREEN_PATTERNS: PtyScreenPatterns = {
  chromeLines: [new RegExp(String.raw`^(?:freebuff|codebuff|(?:[>❯│║┃]\s*)?${COMPOSER_HINT}(?:\s*[│║┃])?)$`, 'i')],
  activeComposer: [new RegExp(String.raw`^[ \t]*(?:[>❯│║┃]\s*)?${COMPOSER_HINT}(?:\s*[│║┃])?\s*$`, 'im')],
  statusLines: [new RegExp(String.raw`^\s*(?:│\s*)?${FREEBUFF_CLI_REFUSAL}`, 'i')],
  loginModalLines: [new RegExp(`${MODAL_LINE_START}(?:⚠\\s*)?freebuff login${MODAL_LINE_END}`, 'i')],
  invalidKeyBanners: [new RegExp(
    `${OPTIONAL_STATUS_START}(?:we${WRAPPED_GAP})?found${WRAPPED_GAP}an?${WRAPPED_GAP}api${WRAPPED_GAP}key${WRAPPED_GAP}but${WRAPPED_GAP}it(?:'s|${WRAPPED_GAP}appears${WRAPPED_GAP}to${WRAPPED_GAP}be)${WRAPPED_GAP}invalid\\.${WRAPPED_GAP}please${WRAPPED_GAP}log${WRAPPED_GAP}?in${WRAPPED_GAP}again(?:${WRAPPED_GAP}to${WRAPPED_GAP}continue)?\\.?${MODAL_LINE_END}`,
    'im'
  )],
  refusalBanners: [new RegExp(
    `${OPTIONAL_STATUS_START}freebuff${WRAPPED_GAP}did${WRAPPED_GAP}not${WRAPPED_GAP}send${WRAPPED_GAP}this${WRAPPED_GAP}message\\b[\\s\\S]{0,160}\\busage${WRAPPED_GAP}policy(?:\\s*\\([^)]{1,80}\\))?\\.?${MODAL_LINE_END}`,
    'im'
  )]
};

// Freebuff's pinned npm release runs as a patched client whose local tools reach the caller.
export function usesFreebuffClientRoute(adapter: DeclarativeAppAdapter): boolean {
  const { execution, installer, transport } = adapter.declarativeApp;
  return adapter.id === 'freebuff-cli' && execution === 'inference' && installer.type === 'npm' && installer.package === 'freebuff'
    && installer.version === FREEBUFF_CLIENT_VERSION && transport.type === 'pty-tui';
}

export function usesFreebuffClientTools(adapter: DeclarativeAppAdapter, request: ModelRequest): boolean {
  const proxy = adapter.declarativeApp.mcpToolProxy;
  return typeof proxy === 'object' && proxy.type === 'freebuff-client' && request.tools.length > 0;
}

/**
 * The freebuff npm package is a launcher that downloads its binary at run time. Grunt instead fetches the
 * pinned release archive itself, checks it against the SHA-256 the npm metadata lists for this platform,
 * and extracts only the expected entries, so nothing unverified runs.
 */
export const freebuffPinnedInstaller: CustomAppInstaller = {
  strategy: 'freebuff-pinned-binary-v1',
  async install({ id, installer, signal, fetcher, backend, stagingPkg, stagingWork, visible, installMounts }: CustomAppInstallContext) {
    if (installer.type !== 'npm' || !installer.version || !isStrictFreebuffReleaseVersion(installer.version)) {
      throw new SourceError('refused', `${id} requires a pinned Freebuff release version`);
    }
    const targetKey = resolveFreebuffTargetKey();
    if (!targetKey) {
      throw new SourceError('not_installed', `${id} has no pinned binary for platform ${process.platform}-${process.arch}. Use another free route with: usegrunt status`);
    }
    const metaUrl = `${FREEBUFF_NPM_REGISTRY_ORIGIN}/freebuff/${encodeURIComponent(installer.version)}`;
    const metaBytes = await fetchPublicHttpsBytes(metaUrl, signal, fetcher, 2 * 1024 * 1024);
    let metaJson: unknown;
    try { metaJson = JSON.parse(metaBytes.toString('utf8')); }
    catch { throw new SourceError('refused', `${id} npm package metadata is not valid JSON`); }
    const expectedChecksum = extractFreebuffChecksum(metaJson, installer.version, targetKey);
    if (!expectedChecksum) {
      throw new SourceError('refused', `${id} has no valid SHA-256 checksum for ${targetKey} (${installer.version})`);
    }
    const archiveUrl = `${FREEBUFF_RELEASE_DOWNLOAD_ORIGIN}/api/releases/download/${encodeURIComponent(installer.version)}/freebuff-${targetKey}.tar.gz`;
    const bytes = await fetchPublicHttpsBytes(archiveUrl, signal, fetcher);
    const actualChecksum = createHash('sha256').update(bytes).digest('hex');
    if (actualChecksum !== expectedChecksum) {
      throw new SourceError('refused', `${id} release archive SHA-256 mismatch for ${targetKey}`);
    }
    const archivePath = join(stagingWork, 'release.tar.gz');
    await writeFile(archivePath, bytes, { mode: 0o600, flag: 'wx' });
    await validateTarGzArchive(archivePath, signal, {
      allowedEntries: FREEBUFF_ARCHIVE_ENTRIES,
      requiredEntries: ['freebuff']
    });
    const stagingBinDir = join(stagingPkg, 'bin');
    await mkdir(stagingBinDir, { mode: 0o700 });
    const spec: SandboxMountSpec = {
      mode: 'install',
      pkgDir: stagingPkg,
      workDir: stagingWork,
      extraRuntimeMounts: installMounts
    };
    const res = await runSandboxedCommand('tar', ['--no-same-owner', '--no-same-permissions', '-xzf', join(visible.work, 'release.tar.gz'), '-C', join(visible.pkg, 'bin')], spec, {
      signal, timeoutMs: 60000, maxOutputBytes: 1024 * 1024, backend
    });
    if (res.code !== 0) throw new SourceError('not_installed', `${id} archive extraction failed. Ensure tar is installed (${tarInstallCommand()}), then run: usegrunt add ${id}`);
    const wasmPath = join(stagingBinDir, 'tree-sitter.wasm');
    if (existsSync(wasmPath)) await chmod(wasmPath, 0o600);
    return FREEBUFF_BINARY;
  }
};

function isFreebuffNpmInstaller(installer: DeclarativeAppInstaller): boolean {
  return installer.type === 'npm' && installer.package === 'freebuff';
}

export const freebuffRuntimeHook: ProviderRuntimeHook = {
  id: 'freebuff-cli',
  ptyScreen: FREEBUFF_SCREEN_PATTERNS,
  customInstaller(installer) {
    return isFreebuffNpmInstaller(installer) ? freebuffPinnedInstaller : undefined;
  },
  augmentAdapter(adapter) {
    if (usesFreebuffClientRoute(adapter)) {
      adapter.declarativeApp.mcpToolProxy ??= { type: 'freebuff-client' };
    }
  },
  classifyCliError(id, sample) {
    return hasFreebuffCliRefusal(sample) ? new PromptPolicyRefusal(`${id} refused the prompt`) : undefined;
  },
  prepareTurn({ adapter, request }) {
    if (!usesFreebuffClientTools(adapter, request)) return undefined;
    // The patched Freebuff bundle loads AGENTS.md as project context, so it keeps the
    // neutral sandbox; its client tools still run in the client's directory.
    // Text-only requests launch stock Freebuff, which keeps the cwd note.
    return {
      includeRequestCwd: false,
      isolatedSessionHome: false,
      runMcpTurn: (ctx: ProviderPtyTurnContext) => ctx.startNativeMcpSession(async (endpoint, lifetime) => {
        const client = await prepareFreebuffClient({
          pkg: ctx.paths.pkg,
          visiblePkg: ctx.visiblePkg
        }).catch((error: unknown) => {
          throw new SourceError('not_installed', `${ctx.appId}: ${error instanceof Error ? error.message : 'client tools are unavailable'}`);
        });
        const text = await withFreebuffBridge(endpoint, ctx.visibleWork, lifetime, bridgeEnv =>
          ctx.execTui({
            signal: lifetime,
            prompt: ctx.prompt,
            args: [client.bundle, ...ctx.transport.args],
            env: bridgeEnv
          })
        );
        return { text, free: true, ...(ctx.adapter.model ? { servedModel: ctx.adapter.model } : {}) };
      })
    };
  }
};
