import { readFile, writeFile } from 'node:fs/promises';
import { fleetQueries, normalizeFleet, renderAudit } from '../dist/fleet-report.js';
import { POSTHOG_QUERY_URL } from './posthog-query.mjs';

const args = process.argv.slice(2);
const [mode, arg, items, output, local = '-'] = args;
const json = async path => path === '-' ? undefined : JSON.parse(await readFile(path, 'utf8'));
if (mode === '--queries' && args.length === 2) {
  console.log(JSON.stringify(fleetQueries(arg)));
} else if (mode === '--fetch' && args.length === 3) {
  const queries = fleetQueries(arg);
  const key = process.env.POSTHOG_READ_KEY;
  if (!key) throw new Error('Set POSTHOG_READ_KEY to a project-scoped query:read key');
  const raw = {};
  for (const [name, payload] of Object.entries(queries)) {
    const response = await fetch(POSTHOG_QUERY_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error('PostHog query failed (HTTP ' + response.status + ')');
    raw[name] = await response.json();
  }
  await writeFile(items, JSON.stringify(normalizeFleet(arg, raw)) + '\n');
} else if (args.length === 4 || args.length === 5) {
  const fleet = arg === '-' ? undefined : normalizeFleet(mode, await json(arg));
  const report = renderAudit(mode, fleet, items === '-' ? {} : await json(items), await json(local), output !== '--handoff');
  if (output === '--handoff') console.log(report);
  else await writeFile(output, report);
} else throw new Error('Usage: fleet-report.mjs --queries DAY | --fetch DAY OUT | DAY fleet.json|- items.json|- report.html|--handoff [recovery.json]');
