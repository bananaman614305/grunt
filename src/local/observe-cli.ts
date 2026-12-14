import { parseArgs } from 'node:util';
import { gruntEnv } from '../brand.js';
import { fetchObservation, installedPort, OBSERVATION_PATH, parsePort } from './daemon-client.js';
import { ResponseTooLarge } from './http-transport.js';
import { OBSERVATION_LIMIT, observationLimit } from './observe.js';
import type { Observation } from './observe.js';

const help = `Usage: usegrunt observe [--limit <N>] [--json] [--port <port>]

Show all in-flight requests, recent completions, route health, and daemon configuration.
--limit <N>  Number of completed requests to include (default ${OBSERVATION_LIMIT}, 0 for live only)
--json       Print the JSON from GET ${OBSERVATION_PATH}?limit=<N>
--port       Use a specific local daemon port

Prompt and response text lengths are reported in bytes. Account labels identify
the access method (for example, a local session or vault grant).
Clients may send X-Grunt-Caller with a short non-secret agent label.`;

const time = (at: number | null) => at === null ? '?' : new Date(at).toISOString();
const ms = (duration: number | null) => duration === null ? '?' : `${Math.round(duration)} ms`;

function render(report: Observation) {
  const { daemon, diagnostics } = report;
  const lines = [`Grunt ${daemon.version ?? 'unknown version'} · ${daemon.readiness} · uptime ${ms(daemon.uptimeMs)} · ${time(report.observedAt)}`,
    `  ${daemon.config.host}:${daemon.config.port} · ${daemon.config.routing} · provider acceptance ${ms(daemon.config.providerAcceptanceMs)} · silence ${ms(daemon.config.providerSilenceMs)}`,
    `  History ${diagnostics.historyAvailable ? 'available' : 'unavailable'} · diagnostic writes queued ${diagnostics.health?.queued ?? '?'} · events dropped in this process ${diagnostics.health?.droppedEvents ?? '?'}`];
  if (diagnostics.losses) {
    lines.push(`  Journal drops ${diagnostics.losses.persistentDroppedEvents ?? '?'} · late ${diagnostics.losses.droppedLateEvents ?? '?'} · metric overflow ${diagnostics.losses.overflowEvents ?? '?'}`);
  }
  for (const [label, requests] of [['In flight', report.inFlight], ['Completed', report.completed]] as const) {
    lines.push('', `${label} (${requests.length})`);
    for (const request of requests) {
      const route = `${request.selectedRoute ?? '?'}${request.upstreamModel ? ` / ${request.upstreamModel}` : ''}`;
      lines.push(`  ${request.id} · ${request.caller ?? request.actor ?? request.kind} · ${request.model ?? '?'} → ${route} · ${request.state ?? '?'} for ${ms(request.stateDurationMs)}`,
        `    Started ${time(request.startedAt)} · ended ${time(request.endedAt)} · elapsed ${ms(request.durationMs)} · queue position ${request.queuePosition ?? '?'}`,
        `    Prompt ${request.promptBytes ?? '?'} bytes · response ${request.responseBytes ?? '?'} bytes · requested output limit ${request.maxOutputTokens ?? '?'}`);
      if (request.errorText) lines.push(`    ${request.errorText}`);
      for (const attempt of request.attempts) {
        lines.push(`    ${attempt.provider ?? '?'} / ${attempt.model ?? '?'} (${attempt.account ?? 'account unknown'}) · ${attempt.outcome ?? 'active'}`,
          `      Started ${time(attempt.startedAt)} · first token ${time(attempt.firstTokenAt)} · latest output ${time(attempt.lastProgressAt)} · ended ${time(attempt.endedAt)}`,
          `      Provider finish ${attempt.providerFinishReason ?? '?'} · output limit ${attempt.maxOutputTokens ?? '?'} · tokens in ${attempt.tokens.input ?? '?'}, out ${attempt.tokens.output ?? '?'}, reasoning ${attempt.tokens.reasoning ?? '?'}`);
        if (attempt.errorText) lines.push(`      ${attempt.errorText}`);
        for (const dispatch of attempt.dispatches) lines.push(`      Dispatch ${time(dispatch.at)} · ${dispatch.model ?? '?'} (${dispatch.account ?? '?'})`);
        for (const transport of attempt.transport) {
          lines.push(`      ${time(transport.at)} · ${transport.type ?? '?'} ${transport.endpoint ?? ''} ${transport.status ?? ''} · ${ms(transport.durationMs)}${transport.errorText ? ` · ${transport.errorText}` : ''}`);
        }
      }
      for (const decision of request.routeDecisions) lines.push(`    ${time(decision.at)} · ${decision.route} ${decision.decision}${decision.reason ? ` (${decision.reason})` : ''}`);
    }
  }
  lines.push('', 'Routes');
  for (const route of report.routes) {
    const cooldown = route.cooldown ? ` · cooldown ${route.cooldown.until === null ? 'indefinite' : `until ${time(route.cooldown.until)}`}` : '';
    const quota = route.quotaWindow?.resetAt ?? route.scheduledQuotaRefillAt;
    lines.push(`  ${route.id} · ${route.state} · ${route.active} active${route.errorCode ? ` · ${route.errorCode}` : ''}${cooldown}${quota === undefined ? '' : ` · quota resets ${time(quota)}`}`);
  }
  return lines.join('\n');
}

export async function observeCommand(args: string[], dependencies: { env?: NodeJS.ProcessEnv; fetcher?: typeof fetch; output?: (text: string) => void } = {}) {
  const { values } = parseArgs({ args, options: { limit: { type: 'string' }, json: { type: 'boolean' },
    port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  const output = dependencies.output ?? console.log;
  if (values.help) { output(help); return; }
  const limit = observationLimit(values.limit), env = dependencies.env ?? process.env;
  const port = parsePort(values.port ?? gruntEnv('PORT', env) ?? String(await installedPort(env)), { errorMessage: 'Invalid observation port; use --port <1-65535>. Example: usegrunt observe --port 8788' });
  let raw: Record<string, unknown>;
  try {
    raw = await fetchObservation({ port, limit, fetcher: dependencies.fetcher });
  } catch (error) {
    if (error instanceof ResponseTooLarge) {
      throw new Error('Local Grunt observation response too large');
    }
    if (error && typeof error === 'object' && 'httpStatus' in error) {
      throw new Error(`Local Grunt observation is unavailable on 127.0.0.1:${port}. Run: usegrunt status`);
    }
    if (
      error instanceof SyntaxError
      || (error instanceof Error && (error.message === 'Invalid local observation' || error.message === 'Empty response body'))
    ) {
      throw new Error('Invalid local Grunt observation. Run: usegrunt update');
    }
    throw new Error(`Local Grunt observation is unavailable on 127.0.0.1:${port}. Run usegrunt setup if the daemon is stopped.`);
  }
  if (!Array.isArray(raw.inFlight) || !Array.isArray(raw.completed) || !Array.isArray(raw.routes)) {
    throw new Error('Invalid local Grunt observation. Run: usegrunt update');
  }
  const report = raw as unknown as Observation;
  output(values.json ? JSON.stringify(report, null, 2) : render(report));
}
