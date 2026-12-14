import { diagnosticRuntimeVersion } from './diagnostic-types.js';
import { readFileSync } from 'node:fs';
import { OBSERVATION_PATH } from './daemon-client.js';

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

export async function runningRuntimeVersion(port: number, signal?: AbortSignal, fetcher = fetch) {
  const timeout = AbortSignal.timeout(3000);
  try {
    const response = await fetcher(`http://127.0.0.1:${port}${OBSERVATION_PATH}?limit=0`, {
      redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) { await response.body?.cancel(); return; }
    const report = await response.json() as { version?: unknown; daemon?: { version?: unknown } };
    if (report?.version === 1) return versionString(report.daemon?.version);
  } catch { signal?.throwIfAborted(); }
}
