import { hasOwnerMode, openPrivateFile, writePrivateFileAtomic } from './private-file.js';
import { constants, lstatSync, openSync, closeSync, fstatSync, readFileSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { bundledRuntimeRegistry, disabledAdapters, isSupportedRuntimeAdapter } from '../registry.js';
import type { Registry } from '../registry.js';
import { readEffectiveRegistry } from './registry.js';

export const AUTOMATIC_POOL_FILE = 'automatic-pool.json';
interface AutomaticPool { version: 1; mode: 'automatic'; serviceSources: string[]; selectedSources?: string[] }
const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(id);
const idList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 100
  && value.every(validId) && new Set(value).size === value.length;
const ids = (value: unknown): value is string[] => idList(value) && value.length > 0;
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => b[i] === id);
const supported = isSupportedRuntimeAdapter;
const owned = (stat: Stats, mode: number) => !stat.isSymbolicLink() && hasOwnerMode(stat, mode);
const serialized = (serviceSources: readonly string[], selectedSources: readonly string[] = serviceSources, registry: Registry = bundledRuntimeRegistry) => {
  if (!idList(serviceSources) || !idList(selectedSources) || selectedSources.some(id => !supported(id, registry))) throw new Error('Invalid managed Grunt source selection');
  return JSON.stringify({ version: 1, mode: 'automatic', serviceSources, selectedSources: [...selectedSources] } satisfies AutomaticPool);
};

function readValidatedAutomaticPool(directory: string): AutomaticPool | undefined {
  let fd: number | undefined;
  try {
    const parent = lstatSync(directory);
    if (!parent.isDirectory() || !owned(parent, 0o700)) return;
    const path = join(directory, AUTOMATIC_POOL_FILE);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || !owned(info, 0o600) || info.size > 16384) return;
    if (process.platform === 'win32') {
      const current = lstatSync(path);
      if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino) return;
    }
    const value = JSON.parse(readFileSync(fd, 'utf8')) as Partial<AutomaticPool>;
    if (value.version !== 1 || value.mode !== 'automatic' || !idList(value.serviceSources)) return;
    if (value.selectedSources !== undefined && !idList(value.selectedSources)) return;
    return value as AutomaticPool;
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Read previously saved explicit sources from a validated automatic-pool receipt
 * only when its `serviceSources` anchor matches the verified service configuration.
 */
export function readAutomaticPoolSources(directory: string, configured: readonly string[], registry?: Registry): string[] | undefined {
  const value = readValidatedAutomaticPool(directory);
  if (!value || !same(value.serviceSources, configured)) return;
  const effective = registry ?? readEffectiveRegistry(directory);
  return [...new Set([...value.serviceSources, ...(value.selectedSources ?? [])])].filter(id => supported(id, effective));
}

// This receipt changes source discovery only. It never grants provider access,
// copies credentials or substitutes for a provider's current consent receipt.
export function automaticPoolSelection(directory: string, configured: readonly string[], curated: readonly string[], managed: boolean, registry?: Registry): { sources: string[]; automatic: boolean; explicit?: string[] } {
  if (!managed) return { sources: [...configured], automatic: false };
  const value = readValidatedAutomaticPool(directory);
  if (!value || !same(value.serviceSources, configured)) return { sources: [...configured], automatic: false };
  const effective = registry ?? readEffectiveRegistry(directory);
  // The old selection can contain removed adapters and supported opt-ins.
  // Keep the service's anchor intact and ignore unsupported saved additions.
  const selectedSources = (value.selectedSources ?? []).filter(id => supported(id, effective) || curated.includes(id) || disabledAdapters.has(id));
  const explicit = [...new Set([...configured, ...selectedSources])];
  return { sources: [...new Set([...explicit, ...curated])], automatic: true, explicit };
}

export async function writeAutomaticPool(directory: string, serviceSources: readonly string[], selectedSources: readonly string[] = serviceSources, registry?: Registry) {
  const effective = registry ?? readEffectiveRegistry(directory);
  const value = serialized(serviceSources, selectedSources, effective);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || !owned(parent, 0o700)) throw new Error('Automatic pool selection requires private owned state');
  await writePrivateFileAtomic(join(directory, AUTOMATIC_POOL_FILE), value);
}

// Only a service already verified by the managed-runtime updater may supply
// this anchor. A private setup manifest must independently match it; a manual
// GRUNT_SOURCES override or unowned/malformed state cannot enroll new sources.
export async function migrateAutomaticPool(directory: string, serviceSources: readonly string[] | undefined, registry?: Registry): Promise<(() => Promise<void>) | undefined> {
  if (!serviceSources || !ids(serviceSources)) return;
  let handle: Awaited<ReturnType<typeof openPrivateFile>> | undefined;
  try {
    handle = await openPrivateFile(join(directory, AUTOMATIC_POOL_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return; // Existing explicit state, including an opt-out, remains authoritative.
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return; }
  finally { await handle?.close(); }
  try {
    handle = await openPrivateFile(join(directory, 'installed-sources.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || !owned(info, 0o600) || info.size > 16384) return;
    const installed: unknown = JSON.parse(await handle.readFile('utf8'));
    if (!ids(installed) || !same(installed, serviceSources)) return;
  } catch { return; }
  finally { await handle?.close(); }
  const effective = registry ?? readEffectiveRegistry(directory);
  const selectedSources = serviceSources.filter(id => supported(id, effective));
  await writeAutomaticPool(directory, serviceSources, selectedSources, effective);
  const written = serialized(serviceSources, selectedSources, effective);
  return async () => {
    // Preserve any user change made during activation instead of rolling it back.
    let current: string;
    try { current = readFileSync(join(directory, AUTOMATIC_POOL_FILE), 'utf8'); } catch { return; }
    if (current === written) await rm(join(directory, AUTOMATIC_POOL_FILE));
  };
}
