export const PI_WORKING_CONTEXT_TOKENS = 262144;
export const PI_MIN_WORKING_CONTEXT_TOKENS = 32768;
export const PI_COMPACTION_MODEL_OVERRIDE = { reserveTokens: 65536, keepRecentTokens: 28672 } as const;
const PI_MEDIUM_CONTEXT_COMPACTION_OVERRIDE = { reserveTokens: 32768, keepRecentTokens: 28672 } as const;
const PI_SMALL_CONTEXT_COMPACTION_OVERRIDE = { reserveTokens: 16384, keepRecentTokens: 14336 } as const;
export const PI_DEFAULT_RETRY_SETTINGS = { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } } as const;
const LEGACY_PI_WORKING_CONTEXT_TOKENS = [36864, 65536, 128000, 131072] as const;
// High default output ceiling so reasoning models are not cut off; outgoing
// max_tokens is clamped per route against each provider's live token limits.
export const PI_MAX_OUTPUT_TOKENS = 65536;
const LEGACY_PI_MAX_OUTPUT_TOKENS = [4096, 8192, 12288, 16384] as const;
const PI_MODEL_INPUT = ['text'] as const;
export const PI_MODEL_COMPAT = { sendSessionAffinityHeaders: true, sessionAffinityFormat: 'openrouter', supportsDeveloperRole: false } as const;
export const PI_SESSION_EXTENSION_FILE = 'grunt-session.js';
export const PI_SESSION_EXTENSION_MAX_BYTES = 64 * 1024;
export const getPiSessionExtensionSource = () => readFile(new URL(`./${PI_SESSION_EXTENSION_FILE}`, import.meta.url), 'utf8');
const piProvider = (port: number, contextWindow = PI_WORKING_CONTEXT_TOKENS) => ({ baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'local',
  models: [{ id: 'grunt', name: 'grunt', reasoning: true, input: [...PI_MODEL_INPUT], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens: PI_MAX_OUTPUT_TOKENS, compat: { ...PI_MODEL_COMPAT } }] });
interface PiContextOptions { workingContextTokens?: number; fromContextWindows?: readonly number[] }
interface PiConfigureOptions extends PiContextOptions { env?: NodeJS.ProcessEnv }
const piFailure = (reason: string) => new SetupRefusal(reason, `Cannot safely update Pi models config: ${reason}. Repair it, then run: npx usegrunt setup`);
type PiProfileFile = 'models.json' | 'settings.json';
const piProfileFailure = (name: PiProfileFile, reason: string) =>
  new SetupRefusal(reason, `Cannot safely update Pi ${name.split('.')[0]} config: ${reason}. Repair it, then run: npx usegrunt setup`);
// Group write is the umask 002 default (Ubuntu's per-user groups); write by every user is not.
const privatePiMode = (mode: number) => process.platform === 'win32' || (mode & 0o002) === 0;
function piContext(env: NodeJS.ProcessEnv, explicit?: number) {
  const setting = explicit ?? (env.GRUNT_WORKING_CONTEXT_TOKENS === undefined ? PI_WORKING_CONTEXT_TOKENS
    : /^\d+$/.test(env.GRUNT_WORKING_CONTEXT_TOKENS) ? Number(env.GRUNT_WORKING_CONTEXT_TOKENS) : NaN);
  if (!Number.isSafeInteger(setting) || setting < PI_MIN_WORKING_CONTEXT_TOKENS || setting > PI_WORKING_CONTEXT_TOKENS) {
    throw new Error(`GRUNT_WORKING_CONTEXT_TOKENS must be an integer from ${PI_MIN_WORKING_CONTEXT_TOKENS} to ${PI_WORKING_CONTEXT_TOKENS}`);
  }
  return setting;
}
async function piDirectory(path: string, create: boolean): Promise<boolean> {
  let current = path, missing = false;
  for (;;) {
    try {
      const info = await lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) throw piFailure('a Pi config path is not a plain directory');
      if (current === path && process.getuid && info.uid !== process.getuid()) throw piFailure('Pi agent directory is owned by another user');
      if (current === path && !privatePiMode(info.mode)) throw piFailure('Pi agent directory is writable by every user');
    } catch (error) {
      if (error instanceof SetupRefusal) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw piFailure('Pi agent directory is unreadable');
      if (current === path) missing = true;
    }
    const parent = dirname(current);
    if (current === parent) break;
    current = parent;
  }
  if (missing && create) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    return piDirectory(path, false);
  }
  return !missing;
}
async function readPrivatePiFile(path: string, label: string, maxBytes = Infinity, sizeError = `Pi ${label} is too large`): Promise<Buffer | undefined> {
  let file;
  try {
    if ((await lstat(path)).isSymbolicLink()) throw piFailure(`Pi ${label} is a symbolic link`);
    file = await openPrivateFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile()) throw piFailure(`Pi ${label} is not a file`);
    if (process.getuid && info.uid !== process.getuid()) throw piFailure(`Pi ${label} is owned by another user`);
    if (!privatePiMode(info.mode)) throw piFailure(`Pi ${label} is writable by every user`);
    if (info.size > maxBytes) throw piFailure(sizeError);
    return await file.readFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SetupRefusal) throw error;
    throw piFailure(`Pi ${label} is unreadable`);
  } finally { await file?.close(); }
}
async function readPiProfile(directory: string, name: PiProfileFile) {
  const path = join(directory, name);
  const missing = { directory, name, path, saved: {} as Record<string, unknown>, text: undefined, data: undefined };
  if (!await piDirectory(directory, false)) return missing;
  const fail = (reason: string) => piProfileFailure(name, `Pi ${name} ${reason}`);
  let data: Buffer | undefined;
  try {
    data = await readPrivatePiFile(path, name, 2 * 1024 * 1024, `Pi ${name} is larger than 2 MiB`);
    if (!data) return missing;
    const text = data.toString('utf8');
    return { directory, name, path, saved: objectOrEmpty(JSON.parse(text), `Pi ${name}`), text, data };
  } catch (error) {
    if (error instanceof SetupRefusal) throw piProfileFailure(name, error.reason);
    throw fail(error instanceof SyntaxError ? 'is not valid JSON' : 'is unreadable or not a JSON object');
  }
}
const readPiConfig = (env: NodeJS.ProcessEnv) =>
  readPiProfile(resolve(env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent')), 'models.json');
const readPiSettings = (directory: string) => readPiProfile(directory, 'settings.json');

async function writePiConfig(current: Awaited<ReturnType<typeof readPiProfile>>, saved: Record<string, unknown>): Promise<Change> {
  const text = JSON.stringify(saved, null, 2) + '\n';
  if (current.text === text) return { changed: false };
  await piDirectory(current.directory, true);
  // Back up the bytes already read, never a second symlink-following copy.
  const checkCurrent = async () => {
    const latest = await readPiProfile(current.directory, current.name);
    if (latest.text !== current.text) {
      const file = current.name.split('.')[0];
      throw new SetupRefusal(`Pi ${file} config changed during setup`, `Pi ${file} config changed during setup; retry without overwriting it`);
    }
  };
  await checkCurrent();
  const suffix = `${process.pid}-${randomUUID()}`;
  const temporary = `${current.path}.${suffix}.tmp`;
  let backup: string | undefined;
  try {
    if (current.text !== undefined) {
      backup = `${current.path}.grunt-backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${suffix}`;
      await writeFile(backup, current.data!, { mode: 0o600, flag: 'wx' });
    }
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    await checkCurrent();
    await rename(temporary, current.path);
    return { changed: true, backup };
  } finally { await rm(temporary, { force: true }); }
}
function localPiProvider(value: unknown, port?: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const provider = value as Record<string, unknown>;
  if (provider.api !== 'openai-completions' || provider.apiKey !== 'local' || typeof provider.baseUrl !== 'string') return false;
  try {
    const url = new URL(provider.baseUrl);
    return url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && !url.username && !url.password && !url.search && !url.hash
      && /^\/v1\/?$/.test(url.pathname) && /^\d+$/.test(url.port) && Number(url.port) >= 1 && Number(url.port) <= 65535 && (port === undefined || Number(url.port) === port);
  } catch { return false; }
}
function managedPiModelInput(input: unknown) {
  return Array.isArray(input) && (
    (input.length === 1 && input[0] === 'text')
    || (input.length === 2 && input[0] === 'text' && input[1] === 'image')
  );
}
function mergeManagedPiCompat(compat: unknown): Record<string, unknown> {
  const existing = compat && typeof compat === 'object' && !Array.isArray(compat) ? compat as Record<string, unknown> : {};
  return { ...PI_MODEL_COMPAT, ...existing };
}
async function readPiExtensionFile(directory: string, name: string) {
  const extensionsDir = join(directory, 'extensions'), path = join(extensionsDir, name);
  if (!await piDirectory(extensionsDir, false)) return { extensionsDir, path, text: undefined as string | undefined };
  const maxBytes = name === PI_SESSION_EXTENSION_FILE ? PI_SESSION_EXTENSION_MAX_BYTES : Infinity;
  const sizeError = `Pi ${name} is larger than 64 KiB`;
  const data = await readPrivatePiFile(path, name, maxBytes, sizeError);
  return { extensionsDir, path, text: data?.toString('utf8') };
}
async function writePiExtensionFile(directory: string, name: string, current: Awaited<ReturnType<typeof readPiExtensionFile>>, text: string): Promise<Change> {
  if (current.text === text) return { changed: false };
  await piDirectory(current.extensionsDir, true);
  const suffix = `${process.pid}-${randomInt(100000, 1000000)}`;
  const temporary = `${current.path}.${suffix}.tmp`;
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx', flush: true });
    const latest = await readPiExtensionFile(directory, name);
    if (latest.text !== current.text) throw new SetupRefusal('Pi session extension changed during setup', 'Pi session extension changed during setup; retry without overwriting it');
    await rename(temporary, current.path);
    await syncDirectory(current.extensionsDir);
    return { changed: true, backup: undefined };
  } finally { await rm(temporary, { force: true }); }
}
const piManagedHeader = '// Managed by Grunt:';
const piBundles = new Map<string, () => Promise<string>>(Object.entries(PI_BUNDLES).map(([name, bundle]) => [bundle.file, () => bundlePiModule(name as PiBundleName)]));
const piBundleFiles = new Set<string>(Object.values(PI_BUNDLES).map(bundle => bundle.file));
const developmentBundles = new Map<string, Promise<string>>();
const piGrammarFiles = [...PI_GRAMMAR_SPECS.map(spec => spec.fileName), PI_GRAMMARS_LICENSE_FILE];
async function readPiBinaryFile(path: string, label: string): Promise<Buffer | undefined> {
  return readPrivatePiFile(path, label);
}
async function piRuntimeFiles() {
  const files = new Map<string, Buffer>();
  for (const [name, bundle] of piBundles) {
    const source = await readFile(new URL(`./${name}`, import.meta.url)).catch(async error => {
      if (error.code !== 'ENOENT') throw error;
      let pending = developmentBundles.get(name);
      if (!pending) {
        pending = bundle().catch(failure => {
          if (developmentBundles.get(name) === pending) developmentBundles.delete(name);
          throw failure;
        });
        developmentBundles.set(name, pending);
      }
      return Buffer.from(await pending);
    });
    files.set(name, name === PI_BUNDLES.session.file ? Buffer.from(stampPiModuleReferences(source.toString('utf8'))) : source);
  }
  for (const name of piGrammarFiles) {
    const path = `${PI_GRAMMARS_DIR}/${name}`;
    const source = await readFile(new URL(`./${path}`, import.meta.url)).catch(async error => {
      if (error.code !== 'ENOENT') throw error;
      if (name === PI_GRAMMARS_LICENSE_FILE) return Buffer.from(await buildPiGrammarsLicenseNotice());
      return readFile(resolvePiGrammarSource(name));
    });
    files.set(path, source);
  }
  return files;
}

function generationId(files: Map<string, Buffer>) {
  const hash = createHash('sha256');
  for (const [name, data] of files) hash.update(`${name}:${data.length}:`).update(data);
  return hash.digest('hex');
}

async function syncDirectory(path: string) {
  // Windows cannot open a directory for fsync through Node's file API.
  if (process.platform === 'win32') return;
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await directory.sync(); } finally { await directory.close(); }
}

async function validGeneration(path: string, id: string, names: Iterable<string>) {
  if (!await piDirectory(join(path, PI_GRAMMARS_DIR), false)) return undefined;
  const priorInstallNames = [
    PI_BUNDLES.receipts.file, PI_BUNDLES.audit.file, PI_BUNDLES.context.file, PI_BUNDLES.tools.file,
    ...piGrammarFiles.map(name => `${PI_GRAMMARS_DIR}/${name}`),
  ];
  const currentLayout = [...names];
  const layouts = [currentLayout, priorInstallNames];
  for (const layout of layouts) {
    const files = new Map<string, Buffer>();
    let valid = true;
    for (const name of layout) {
      const data = await readPiBinaryFile(join(path, name), name);
      if (!data || (piBundleFiles.has(name) && !data.toString('utf8', 0, piManagedHeader.length).startsWith(piManagedHeader))) { valid = false; break; }
      files.set(name, data);
    }
    if (valid && generationId(files) === id) return layout;
  }
  return undefined;
}

async function stageGeneration(root: string, id: string, files: Map<string, Buffer>) {
  const target = join(root, id);
  if (await piDirectory(target, false)) {
    if (!await validGeneration(target, id, files.keys())) throw piFailure('Pi runtime generation is incomplete or modified');
    await piDirectory(join(target, '.readers'), true);
    return false;
  }
  const temporary = join(root, `${id}.${process.pid}-${randomInt(100000, 1000000)}.tmp`);
  await mkdir(temporary, { mode: 0o700 });
  try {
    await mkdir(join(temporary, '.readers'), { mode: 0o700 });
    const grammars = join(temporary, PI_GRAMMARS_DIR);
    await mkdir(grammars, { mode: 0o700 });
    for (const [name, data] of files) {
      await writeFile(join(temporary, name), data, { mode: 0o600, flag: 'wx', flush: true });
    }
    await syncDirectory(grammars);
    await syncDirectory(temporary);
    await rename(temporary, target);
    await syncDirectory(root);
    return true;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

async function removeEmptyDirectory(path: string) {
  await rmdir(path).catch(error => {
    if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error;
  });
}

async function lockPiRuntime(root: string) {
  const lockPath = join(root, '.install-lock');
  const startTicks = await readProcessStartTicks(process.pid);
  const next = { ownerPid: process.pid, token: randomUUID(), ...(startTicks ? { startTicks } : {}) };
  const invalidLease = () => piFailure('invalid Pi runtime installer lock');
  const readJson = async (path: string) => {
    const data = await readPiBinaryFile(path, 'runtime installer lock');
    return data && JSON.parse(data.toString());
  };
  const deadline = Date.now() + 30_000;
  const busy = 'Pi runtime installer is busy';
  for (;;) {
    try {
      await linkExclusiveJson(lockPath, next);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (Date.now() >= deadline) throw piFailure(busy);
    const owner = await readJson(lockPath);
    if (!owner) continue;
    const previous = parseProcessLease(owner, invalidLease);
    if (!await isProcessLeaseAlive(previous)) {
      try {
        await recoverProcessLease({
          claimsDirectory: join(root, '.install-claims'), lockPath, previous, next, readJson, invalidLease,
          ensureClaimsDir: async path => { await piDirectory(path, true); },
          messages: { liveOwner: busy, liveRecovery: busy, recoveryLimit: 'Too many interrupted Pi installers', ownerChanged: busy }
        });
        break;
      } catch (error) {
        if (!(error instanceof Error && error.message === busy) && (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    await delay(50);
  }
  return async () => {
    const current = await readJson(lockPath);
    if (current && parseProcessLease(current, invalidLease).token === next.token) await rm(lockPath);
  };
}

// A Pi process may first need its audit module or a grammar long after startup.
async function generationInUse(path: string) {
  for (const name of await readdir(path)) {
    const match = /^\.grunt-session-([1-9]\d*)$/.exec(name);
    if (!match) continue;
    const file = join(path, name);
    const marker = await readPiBinaryFile(file, 'session marker');
    if (marker?.toString() !== '// Managed by Grunt: active Pi session') continue;
    if (await isProcessLeaseAlive({ ownerPid: Number(match[1]), token: name })) return true;
    await rm(file);
  }
  return false;
}

async function closePiReaders(path: string, legacySafe: boolean) {
  const readers = join(path, '.readers');
  if (!await piDirectory(readers, false)) return legacySafe;
  if (await generationInUse(readers)) return false;
  // rmdir and exclusive marker creation compete atomically. A reader that
  // started after the scan either keeps this directory nonempty or reloads.
  try { await rmdir(readers); return true; }
  catch (error) {
    if (['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

async function writePiSessionExtension(directory: string): Promise<Change> {
  const initial = await readPiExtensionFile(directory, PI_SESSION_EXTENSION_FILE);
  if (initial.text !== undefined && !initial.text.startsWith(piManagedHeader)) return { changed: false };
  const root = join(initial.extensionsDir, 'grunt-pi-runtime');
  await piDirectory(initial.extensionsDir, true);
  await piDirectory(root, true);
  const unlock = await lockPiRuntime(root);
  try { return await publishPiRuntime(directory, root); } finally { await unlock(); }
}

async function piBootIdentity() {
  const id = await readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '');
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id.trim())) return undefined;
  return createHash('sha256').update(id.trim()).digest('hex');
}

async function publishPiRuntime(directory: string, root: string): Promise<Change> {
  const current = await readPiExtensionFile(directory, PI_SESSION_EXTENSION_FILE);
  if (current.text !== undefined && !current.text.startsWith(piManagedHeader)) return { changed: false };
  const files = await piRuntimeFiles();
  const id = generationId(files);
  const obsolete = (await readdir(root)).filter(name => name !== id && /^[a-f0-9]{64}$/.test(name));
  const legacy = new Map<string, Buffer>();
  const oldGrammars = join(current.extensionsDir, PI_GRAMMARS_DIR);
  const hasGrammars = await piDirectory(oldGrammars, false);
  for (const [name, data] of files) {
    if (!piBundles.has(name) && !hasGrammars) continue;
    const old = await readPiBinaryFile(join(current.extensionsDir, name), name);
    if (!old) continue;
    if (piBundles.has(name) && !old.toString('utf8', 0, piManagedHeader.length).startsWith(piManagedHeader)) throw piFailure(`Pi ${name} is not managed by Grunt`);
    if (piBundles.has(name) || old.equals(data)) legacy.set(name, old);
  }

  // Commit the boot identity with the activation. Legacy extensions cannot
  // register readers, and a wall clock adjustment is no evidence of a reboot.
  const previousBoot = /const runtimeBase = '\.\/grunt-pi-runtime\/[a-f0-9]{64}\/';\n\/\/ Pi activation boot: ([a-f0-9]{64})$/m.exec(current.text ?? '')?.[1];
  const boot = legacy.size || obsolete.length ? await piBootIdentity() : undefined;
  const legacySafe = !!boot && !!previousBoot && previousBoot !== boot;
  const activationBoot = boot ?? previousBoot;
  const stamp = activationBoot ? `\n// Pi activation boot: ${activationBoot}` : '';
  const extensionSource = await getPiSessionExtensionSource();
  const script = stampPiModuleReferences(extensionSource
    .replace("const runtimeBase = './';", `const runtimeBase = './grunt-pi-runtime/${id}/';${stamp}`));
  if (script === extensionSource || Buffer.byteLength(script) > PI_SESSION_EXTENSION_MAX_BYTES) throw piFailure('Invalid Pi session extension');
  const staged = await stageGeneration(root, id, files);
  const activated = await writePiExtensionFile(directory, PI_SESSION_EXTENSION_FILE, current, script);
  // Only remove recognized files. Preserve edits, unknown files and other installers' staging directories.
  let cleaned = false;
  for (const name of obsolete) {
    const path = join(root, name);
    if (!await piDirectory(path, false)) continue;
    const matchedLayout = await validGeneration(path, name, files.keys());
    if (!matchedLayout) continue;
    if ((await readPiExtensionFile(directory, PI_SESSION_EXTENSION_FILE)).text !== script) break;
    if (await generationInUse(path) || !await closePiReaders(path, legacySafe)) continue;
    for (const file of matchedLayout) await rm(join(path, file), { force: true });
    await removeEmptyDirectory(join(path, PI_GRAMMARS_DIR));
    await removeEmptyDirectory(path);
    cleaned = true;
  }
  if (legacySafe) {
    for (const [name, old] of legacy) {
      const path = join(current.extensionsDir, name);
      if ((await readPiBinaryFile(path, name))?.equals(old)) {
        await rm(path);
        cleaned = true;
      }
    }
    if (hasGrammars) await removeEmptyDirectory(oldGrammars);
  }
  return staged || cleaned ? { changed: true, backup: undefined } : activated;
}
function managedPiModel(model: Record<string, unknown>) {
  const cost = model.cost && typeof model.cost === 'object' && !Array.isArray(model.cost) ? model.cost as Record<string, unknown> : {};
  return model.id === 'grunt' && model.name === 'grunt' && typeof model.reasoning === 'boolean'
    && (model.maxTokens === PI_MAX_OUTPUT_TOKENS || (LEGACY_PI_MAX_OUTPUT_TOKENS as readonly unknown[]).includes(model.maxTokens))
    && managedPiModelInput(model.input)
    && ['input', 'output', 'cacheRead', 'cacheWrite'].every(key => cost[key] === 0);
}
function piModels(provider: Record<string, unknown>) {
  if (provider.models === undefined) return [] as Record<string, unknown>[];
  if (!Array.isArray(provider.models) || provider.models.some(model => !model || typeof model !== 'object' || Array.isArray(model))) throw piFailure('Pi grunt provider has invalid models');
  return provider.models as Record<string, unknown>[];
}
async function writePiSettings(current: Awaited<ReturnType<typeof readPiSettings>>, contextWindow: unknown): Promise<Change> {
  let override: { reserveTokens: number; keepRecentTokens: number } = PI_SMALL_CONTEXT_COMPACTION_OVERRIDE;
  if (typeof contextWindow === 'number' && contextWindow >= PI_WORKING_CONTEXT_TOKENS) override = PI_COMPACTION_MODEL_OVERRIDE;
  else if (typeof contextWindow === 'number' && contextWindow >= 131072) override = PI_MEDIUM_CONTEXT_COMPACTION_OVERRIDE;
  const rawCompaction = current.saved.compaction;
  if (rawCompaction !== undefined && (!rawCompaction || typeof rawCompaction !== 'object' || Array.isArray(rawCompaction))) {
    throw piProfileFailure('settings.json', 'Pi settings.json has invalid compaction config');
  }
  const compaction = (rawCompaction ?? {}) as Record<string, unknown>;
  const rawOverrides = compaction.modelOverrides;
  if (rawOverrides !== undefined && (!rawOverrides || typeof rawOverrides !== 'object' || Array.isArray(rawOverrides))) {
    throw piProfileFailure('settings.json', 'Pi settings.json has invalid compaction modelOverrides');
  }
  const modelOverrides = (rawOverrides ?? {}) as Record<string, unknown>;
  const existingOverride = modelOverrides['grunt/grunt'];
  const overrideMatches = Boolean(
    existingOverride && typeof existingOverride === 'object' && !Array.isArray(existingOverride)
    && (existingOverride as Record<string, unknown>).reserveTokens === override.reserveTokens
    && (existingOverride as Record<string, unknown>).keepRecentTokens === override.keepRecentTokens
    && Object.keys(existingOverride as Record<string, unknown>).length === 2
  );
  if (overrideMatches && current.saved.retry !== undefined) return { changed: false };
  const updated: Record<string, unknown> = {
    ...current.saved,
    compaction: {
      ...compaction,
      modelOverrides: {
        ...modelOverrides,
        'grunt/grunt': { ...override }
      }
    },
    ...(current.saved.retry === undefined ? { retry: { ...PI_DEFAULT_RETRY_SETTINGS, provider: { ...PI_DEFAULT_RETRY_SETTINGS.provider } } } : {})
  };
  return writePiConfig(current, updated);
}

export async function configurePi(port = 8788, options: PiConfigureOptions = {}): Promise<Change> {
  const env = options.env ?? process.env, current = await readPiConfig(env), providers = objectOrEmpty(current.saved.providers, 'Pi models config');
  const previous = providers.grunt;
  if (previous !== undefined && !localPiProvider(previous)) throw new SetupRefusal('Pi has an unmanaged grunt provider', 'An unmanaged Grunt Pi provider already exists; preserve it under another provider name before running Grunt setup');
  const provider = objectOrEmpty(previous, 'Grunt Pi provider'), models = piModels(provider), primary = models.filter(model => model.id === 'grunt');
  if (primary.length > 1) throw piFailure('Pi grunt provider lists model grunt twice');
  if (previous !== undefined && (primary.length !== 1 || primary[0]!.name !== 'grunt')) {
    throw new SetupRefusal('Pi has an unmanaged grunt model', 'An unmanaged Grunt Pi model already exists; preserve it under another provider name before running Grunt setup');
  }
  return updatePiProfile(current, provider, models, port, env, options, false);
}

async function updatePiProfile(current: Awaited<ReturnType<typeof readPiConfig>>, provider: Record<string, unknown>,
  models: Record<string, unknown>[], port: number, env: NodeJS.ProcessEnv, options: PiContextOptions, migrating: boolean) {
  const providers = objectOrEmpty(current.saved.providers, 'Pi models config');
  const primary = models.find(model => model.id === 'grunt');
  const explicit = !migrating && (options.workingContextTokens !== undefined || env.GRUNT_WORKING_CONTEXT_TOKENS !== undefined);
  const from = options.fromContextWindows ?? LEGACY_PI_WORKING_CONTEXT_TOKENS;
  const contextWindow = piContext(env, options.workingContextTokens), generated = piProvider(port, contextWindow);
  const defaults = generated.models[0]!;
  const currentSettings = await readPiSettings(current.directory);
  const merged = models.map(model => {
    if (model.id !== 'grunt') return model;
    const managed = managedPiModel(model);
    return { ...model, ...(managed ? { reasoning: defaults.reasoning, input: defaults.input, maxTokens: defaults.maxTokens, compat: mergeManagedPiCompat(model.compat) } : {}),
      ...(explicit || managed && typeof model.contextWindow === 'number' && from.includes(model.contextWindow) ? { contextWindow } : {}) };
  });
  if (!primary) merged.push(defaults);
  const configChange = await writePiConfig(current, { ...current.saved, providers: { ...providers, grunt: { ...provider, ...(migrating ? {} : generated), models: merged } } });
  const window = merged.find(model => model.id === 'grunt')?.contextWindow;
  const settingsChange = await writePiSettings(currentSettings, window);
  const extensionChange = await writePiSessionExtension(current.directory);
  const combined = combine(configChange, settingsChange, extensionChange);
  return migrating && combined.changed ? { ...combined, contextChanged: window !== primary?.contextWindow } : combined;
}
/** Update the output budget, input modalities, reasoning capability, compaction/retry defaults, session pinning hooks, and legacy context of an existing managed profile on this daemon's endpoint. */
export async function migrateManagedPiWorkingContext(port: number, env: NodeJS.ProcessEnv = process.env, options: PiContextOptions = {}): Promise<Change & { contextChanged?: boolean }> {
  const current = await readPiConfig(env);
  if (current.text === undefined) return { changed: false };
  const provider = objectOrEmpty(current.saved.providers, 'Pi models config').grunt;
  if (!localPiProvider(provider, port)) return { changed: false };
  const selected = provider as Record<string, unknown>, models = piModels(selected), primary = models.filter(model => model.id === 'grunt');
  if (primary.length !== 1 || !managedPiModel(primary[0]!)) return { changed: false };
  return updatePiProfile(current, selected, models, port, env, options, true);
}
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { openPrivateFile } from './private-file.js';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isProcessLeaseAlive, linkExclusiveJson, parseProcessLease, readProcessStartTicks, recoverProcessLease } from './lease-lock.js';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { SetupRefusal } from './setup-failure.js';
import { bundlePiModule, PI_BUNDLES, PI_GRAMMAR_SPECS, PI_GRAMMARS_DIR, PI_GRAMMARS_LICENSE_FILE, buildPiGrammarsLicenseNotice, resolvePiGrammarSource, stampPiModuleReferences } from './pi-bundles.js';

type Change = { changed: boolean; backup?: string | undefined };
const objectOrEmpty = (value: unknown, what: string) => {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${what}`);
  return value as Record<string, unknown>;
};
const combine = (...changes: Change[]): Change => {
  const written = changes.filter(change => change.changed);
  return written.length ? { changed: true, backup: written.find(change => change.changed && change.backup)?.backup } : { changed: false };
};
type PiBundleName = keyof typeof PI_BUNDLES;

