import { diagnosticRuntimeVersion } from './diagnostic-types.js';
import { readFileSync } from 'node:fs';
import { fetchObservation } from './daemon-client.js';

const versionString = (value: unknown) => typeof value === 'string' && diagnosticRuntimeVersion.test(value) ? value : undefined;

/** Package identity, never a model-supplied version or the status schema version. */
export function installedRuntimeVersion(): string | undefined {
  if (typeof GRUNT_BUNDLED_VERSION !== 'undefined') return GRUNT_BUNDLED_VERSION;
  try {
    const value: unknown = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const version = value && typeof value === 'object' && 'version' in value ? value.version : undefined;
    return versionString(version);
  } catch { return undefined; }
}

/** Content revision of the packaged daemon. Source runs may have no build ID. */
export function installedRuntimeBuild(): string | undefined {
  return typeof GRUNT_BUNDLED_BUILD === 'undefined' ? undefined : GRUNT_BUNDLED_BUILD;
}

export async function runningRuntimeVersion(port: number, signal?: AbortSignal, fetcher = fetch) {
  try {
    const report = await fetchObservation({ port, limit: 0, fetcher, signal, timeoutMs: 3000 }) as { daemon?: { version?: unknown } };
    return versionString(report.daemon?.version);
  } catch { signal?.throwIfAborted(); }
}
