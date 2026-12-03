import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createPublicHttpsFetcher, isCatalogOfferZeroPrice } from '../src/local/declarative-api.ts';
import { readBoundedJson } from '../src/local/http-transport.ts';

const publicFetch = createPublicHttpsFetcher({});
const DAY = 86400000;
const publicModels = {
  opencode: 'https://opencode.ai/zen/v1/models', kilo: 'https://ai-gateway.kilo.ai/api/v1/models',
  'mistral-vibe': 'https://api.mistral.ai/v1/models', livekit: 'https://agent-gateway.livekit.cloud/v1/models',
  pollinations: 'https://gen.pollinations.ai/v1/models', beatapi: 'https://api.beatapi.io/v1/models',
  nous: 'https://inference-api.nousresearch.com/v1/models', numes: 'https://api.numes.ai/api/v1/models',
  inferbase: 'https://api.inferbase.ai/v1/models', tokenrouter: 'https://api.tokenrouter.com/v1/models',
  kyrune: 'https://kyrune.com/api/v1/models', axforge: 'https://api.axforge.ai/v1/models',
  zro: 'https://zro.moonmath.ai/v1/models', tokenharbor: 'https://tokenharbor.ai/v1/models',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
  zai: 'https://api.z.ai/api/paas/v4/models'
};
export function endpoint(registry, adapter) {
  const api = adapter.declarative ?? registry.openAiMigrations?.[adapter.id] ?? registry.declarativeMigrations?.[adapter.id];
  const path = api?.modelsEndpoint ?? api?.compatibleApi?.catalogAvailabilityPath;
  if (api?.baseUrl && path && !path.includes('{')) return new URL(path, api.baseUrl).href;
  return publicModels[adapter.id];
}
export function frontierOffer(row) {
  const name = row.id.split('/').at(-1);
  // Only versioned frontier families with explicit generation capabilities qualify.
  const family = /^(?:deepseek[-_.]v[4-9]|claude[-_.](?:opus|sonnet)|gpt-[5-9]|gemini-[3-9]|qwen-?[3-9](?:[.][0-9]+)?-(?:max|next|(?:coder-)?(?:235|397|480)b)|kimi-k[2-9]|glm-[5-9]|hy[3-9])(?:[.:-]|$)/i;
  if (!family.test(name) || /guard|moderat|classifi|embed|rerank|reward|safety|tts|image-gen|transcrib/i.test([row.id, row.name, row.type, row.task].join(' '))) return false;
  const chat = Array.isArray(row.endpoint_capabilities) && row.endpoint_capabilities.includes('chat_completions') || row.capabilities?.tool_calling === true
    || ['text-generation', 'conversational'].includes(row.pipeline_tag)
    || Array.isArray(row.architecture?.output_modalities) && row.architecture.output_modalities.includes('text')
      && Array.isArray(row.supported_parameters) && row.supported_parameters.includes('tools');
  return Boolean(chat && isCatalogOfferZeroPrice(row, undefined, Date.now(), true));
}
async function probe(url) {
  if (!url) return { status: 'unsupported catalog' };
  try {
    const signal = AbortSignal.timeout(8000);
    const response = await publicFetch(url, { redirect: 'error', signal, headers: { Accept: 'application/json' } });
    if (!response.ok) {
      await response.body?.cancel();
      // Google's documented model list requires a bearer key. Its anonymous response can be 404.
      if (url === publicModels.gemini && response.status === 404) return { status: 'auth-gated', http: response.status };
      return { status: response.status >= 500 ? 'failed' : [401, 403].includes(response.status) ? 'auth-gated' : response.status === 404 ? 'unsupported catalog' : 'unavailable', http: response.status };
    }
    let body;
    try { body = await readBoundedJson(response, signal, 2 * 1024 * 1024); } catch { return { status: 'incomplete catalog' }; }
    if (!Array.isArray(body.data) || !body.data.every(m => typeof m?.id === 'string') || body.has_more || body.next || body.next_page_token) return { status: 'incomplete catalog' };
    const expired = body.data.filter(m => m.expiration_date && Date.parse(m.expiration_date) <= Date.now()).map(m => m.id);
    const models = body.data.map(m => m.id);
    const free = body.data.filter(frontierOffer).map(m => m.id);
    return { status: 'ok', http: response.status, models, free, expired };
  } catch (error) { return { status: error.code === 'refused' ? 'unavailable' : 'failed' }; }
}

export function classify(adapter, probe, previous, fast, date) {
  const yesterday = new Date(Date.parse(date) - DAY).toISOString().slice(0, 10);
  // Older cache entries held streak totals without their dated observations.
  const dated = previous?.evidence?.length ? previous : undefined;
  const prior = dated?.date === date ? dated.prior ?? {} : dated?.date === yesterday ? dated : {};
  const failures = probe.status === 'failed' ? (prior.failures ?? 0) + 1 : 0;
  const deadDays = failures && fast?.transientInstalls >= 3 && !fast.ok ? (prior.deadDays ?? 0) + 1 : 0;
  const toolDays = fast?.toolFaultInstalls >= 3 && fast.toolFault > fast.okTool ? (prior.toolDays ?? 0) + 1 : 0;
  const expected = adapter.models ?? (adapter.model ? [adapter.model] : []);
  const missing = probe.status === 'ok' && previous?.catalogDate ? expected.filter(id => previous?.models?.includes(id) && !probe.models.includes(id)) : [];
  const promotions = (probe.free ?? []).filter(id => !expected.includes(id) && !previous?.free?.includes(id));
  const expired = adapter.expires && date > adapter.expires || expected.length && expected.every(id => probe.expired?.includes(id));
  const retirement = expired ? 'expired offer' : missing.length === expected.length && missing.length ? 'previously listed models disappeared'
    : deadDays >= 7 ? 'consecutive daily probe and fleet failures' : undefined;
  const probation = retirement ? undefined : toolDays >= 3 ? 'consecutive days of tool faults at fleet quorum'
    : failures >= 2 ? 'consecutive daily catalog failures' : undefined;
  const evidence = [...(previous?.evidence ?? []).filter(day => day.date < date && Date.parse(date) - Date.parse(day.date) < 14 * DAY),
    { date, endpoint: probe.endpoint, status: probe.status, http: probe.http, fleet: fast ?? null,
      expected, present: expected.filter(id => probe.models?.includes(id)), expires: adapter.expires, expiredModels: probe.expired }];
  return { state: { date, evidence, catalogDate: probe.status === 'ok' ? date : previous?.catalogDate, prior: { failures: prior.failures, deadDays: prior.deadDays, toolDays: prior.toolDays }, failures, deadDays, toolDays, models: probe.models ?? previous?.models, free: probe.free ?? previous?.free },
    report: { route: adapter.id, status: probe.status, http: probe.http, failures, deadDays, toolDays, promotions, missing, previousCatalogDate: previous?.catalogDate, retirement, probation, evidence } };
}

export async function scan(registry, history, overlay, date, get = probe) {
  const state = {}, reports = [];
  const rows = [...registry.adapters, ...(registry.candidates ?? [])];
  for (const adapter of rows) {
    const url = endpoint(registry, adapter);
    // Only model-list APIs are eligible. A candidate can document a disallowed
    // transport before it has an install descriptor.
    if (/browser[- ]web[- ]chat|desktop[- ]ide[- ]scrap/i.test([adapter.install, adapter.notes].join(' '))) {
      reports.push({ route: adapter.id, status: 'excluded transport', promotions: [], missing: [] });
      continue;
    }
    const result = await get(url, adapter);
    const { state: next, report } = classify(adapter, { ...result, endpoint: url }, history[adapter.id], overlay.routes?.[adapter.id]?.fast, date);
    state[adapter.id] = next;
    reports.push({ ...report, endpoint: url });
  }
  const remove = new Set(reports.filter(r => r.retirement).map(r => r.route));
  const kept = registry.adapters.filter(a => !remove.has(a.id));
  for (const tier of ['stable', 'experimental']) {
    const before = registry.adapters.filter(a => a.tier === tier).reduce((s, a) => s + a.weight, 0);
    const remaining = kept.filter(a => a.tier === tier);
    const after = remaining.reduce((s, a) => s + a.weight, 0);
    if (after && after !== before) for (const a of remaining) a.weight *= before / after;
  }
  const retirements = registry.adapters.filter(a => remove.has(a.id));
  if (retirements.length) {
    registry.adapters = kept;
    registry.retired = [...(registry.retired ?? []), ...retirements.map(a => a.id)];
    registry.published = new Date().toISOString();
  }
  return { state, reports, changed: !!retirements.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , registryPath, historyPath, signalsPath, reportPath, fixture] = process.argv;
  const load = async path => JSON.parse(await readFile(path, 'utf8'));
  const registry = await load(registryPath);
  const history = await load(historyPath).catch(error => { if (error.code === 'ENOENT') return {}; throw error; });
  const fixtures = fixture && await load(fixture);
  const date = new Date().toISOString().slice(0, 10);
  const result = await scan(registry, history, await load(signalsPath), date, fixtures ? async (_, a) => fixtures[a.id] ?? { status: 'unavailable' } : undefined);
  await writeFile(historyPath, JSON.stringify(result.state));
  if (result.changed) await writeFile(registryPath, JSON.stringify(registry, null, 2) + '\n');
  const leads = result.reports.filter(r => r.retirement || r.probation || r.promotions.length || r.missing.length);
  console.log(JSON.stringify(result.reports));
  if (leads.length) await writeFile(reportPath, JSON.stringify({ date, findings: leads }, null, 2) + '\n');
}
