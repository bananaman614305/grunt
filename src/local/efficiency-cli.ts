import type { DiagnosticMetrics } from './diagnostic-metrics.js';
import { gruntEnv } from '../brand.js';
import { fetchBoundedJson, installedPort, parsePort } from './daemon-client.js';
import { ResponseTooLarge } from './http-transport.js';

export interface EfficiencyCommandDependencies {
  fetcher?: typeof fetch;
  output?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
}
/** Aggregate reads only. This command never probes sources or changes scheduling. */
export async function efficiencyCommand(args: string[], dependencies: EfficiencyCommandDependencies = {}) {
  const usage = 'Usage: usegrunt efficiency metrics [--port <port>] [--since <epoch-ms>] [--until <epoch-ms>]';
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    (dependencies.output ?? console.log)(usage);
    return;
  }
  if (args[0] !== 'metrics') throw new Error(usage);
  let port: number | undefined;
  const times: { since?: number; until?: number } = {};
  const seen = new Set<string>();
  for (let i = 1; i < args.length; i += 2) {
    const flag = args[i]!, raw = args[i + 1];
    if (!['--port', '--since', '--until'].includes(flag) || seen.has(flag) || !raw || !/^\d+$/.test(raw)) throw new Error('Invalid efficiency argument');
    seen.add(flag); const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid efficiency argument');
    if (flag === '--port') { if (value < 1024 || value > 65535) throw new Error('Invalid efficiency port'); port = value; }
    else times[flag === '--since' ? 'since' : 'until'] = value;
  }
  if (times.since !== undefined && times.until !== undefined && times.since > times.until) throw new Error('Invalid efficiency window');
  if (port === undefined) {
    const env = dependencies.env ?? process.env;
    const text = gruntEnv('PORT', env) ?? String(await installedPort(env));
    port = parsePort(text, { min: 1024, errorMessage: 'Invalid efficiency port' });
  }
  const url = new URL(`http://127.0.0.1:${port}/v1/diagnostics/metrics`);
  for (const [key, value] of Object.entries(times)) url.searchParams.set(key, String(value));
  let report: DiagnosticMetrics;
  try {
    report = await fetchBoundedJson(url.href, dependencies.fetcher ?? fetch, 16 * 1024 * 1024, undefined, { timeoutMs: 5000 }) as DiagnosticMetrics;
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      throw new Error('Efficiency report exceeds the bounded output size');
    }
    if (error instanceof SyntaxError) throw new Error('Invalid efficiency report');
    throw new Error('Local efficiency measurements are unavailable');
  }
  if (report.version !== 1 || !Array.isArray(report.buckets) || report.coverage?.available !== true) throw new Error('Invalid efficiency report');
  (dependencies.output ?? console.log)(JSON.stringify(report, null, 2));
  return report;
}
